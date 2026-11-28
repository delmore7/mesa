import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import type {
  ExpressionContext,
  ValidationIssue,
  WorkflowForm,
} from "./types";
import { evaluateExpression, ExpressionError } from "./expression";

export interface FormValidationOptions {
  context?: ExpressionContext;
}

export interface FormValidationResult {
  valid: boolean;
  data: Record<string, unknown>;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
}

interface RuleState {
  visible: boolean;
  required: boolean;
  readonly: boolean;
  value?: unknown;
}

const ajv = new Ajv2020({ allErrors: true, strict: false, allowUnionTypes: true });
addFormats(ajv);

const schemaCache = new Map<string, ReturnType<typeof ajv.compile>>();

function compileSchema(schema: Record<string, unknown>) {
  const key = JSON.stringify(schema);
  const cached = schemaCache.get(key);
  if (cached) return cached;
  const compiled = ajv.compile(schema);
  schemaCache.set(key, compiled);
  return compiled;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEmpty(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    value === "" ||
    (Array.isArray(value) && value.length === 0)
  );
}

export function evaluateFormRules(
  form: WorkflowForm,
  data: Record<string, unknown>,
  context: ExpressionContext = {},
): { data: Record<string, unknown>; state: Record<string, RuleState>; issues: ValidationIssue[] } {
  const state: Record<string, RuleState> = {};
  const issues: ValidationIssue[] = [];
  const next = { ...data };
  const ruleContext: ExpressionContext = { ...context, form: next };

  for (const rule of form.rules ?? []) {
    let result: unknown;
    try {
      result = evaluateExpression(rule.expression, ruleContext);
    } catch (error) {
      issues.push({
        path: `/${rule.target}`,
        code: error instanceof ExpressionError ? error.code : "RULE_EVALUATION_ERROR",
        message: rule.message ?? `Rule '${rule.id}' failed: ${(error as Error).message}`,
        severity: "error",
        field: rule.target,
        expressionId: rule.id,
      });
      continue;
    }
    const current = state[rule.target] ?? {
      visible: true,
      required: false,
      readonly: false,
    };
    if (rule.effect === "visible") current.visible = Boolean(result);
    if (rule.effect === "required") current.required = Boolean(result);
    if (rule.effect === "readonly") current.readonly = Boolean(result);
    if (rule.effect === "value") current.value = result;
    state[rule.target] = current;
  }

  for (const [field, rule] of Object.entries(state)) {
    if (rule.value !== undefined && !field.includes(".")) {
      next[field] = rule.value;
    }
    if (!rule.visible && (form.settings?.clearHiddenValues ?? true) && !field.includes(".")) {
      delete next[field];
    }
  }

  return { data: next, state, issues };
}

export function validateFormData(
  form: WorkflowForm,
  input: unknown,
  options: FormValidationOptions = {},
): FormValidationResult {
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];

  if (!isPlainObject(input)) {
    return {
      valid: false,
      data: {},
      errors: [{ path: "/", code: "TYPE", message: "Form data must be an object" }],
      warnings,
    };
  }

  const evaluated = evaluateFormRules(form, input, options.context ?? {});
  errors.push(...evaluated.issues);
  const data = evaluated.data;

  try {
    const validate = compileSchema(form.jsonSchema);
    const valid = validate(data);
    if (!valid) {
      for (const error of validate.errors ?? []) {
        const path = error.instancePath || (error.params?.missingProperty ? `/${error.params.missingProperty}` : "/");
        errors.push({
          path,
          code: error.keyword.toUpperCase(),
          message: error.message ?? "Invalid value",
          field: path.replace(/^\//, "").split("/")[0],
        });
      }
    }
  } catch (error) {
    errors.push({
      path: "/",
      code: "INVALID_FORM_SCHEMA",
      message: `Form schema cannot be compiled: ${(error as Error).message}`,
    });
  }

  for (const [field, rule] of Object.entries(evaluated.state)) {
    if (!rule.required) continue;
    if (isEmpty(data[field])) {
      const definition = form.rules?.find(
        (candidate) => candidate.target === field && candidate.effect === "required",
      );
      errors.push({
        path: `/${field}`,
        code: "REQUIRED",
        message: definition?.message ?? `${field} is required`,
        field,
        expressionId: definition?.id,
      });
    }
  }

  return { valid: errors.length === 0, data, errors, warnings };
}
