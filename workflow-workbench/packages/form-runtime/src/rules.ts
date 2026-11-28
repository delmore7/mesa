/**
 * Rule evaluation and field-state merging.
 *
 * The default evaluator is the safe local comparison parser. Pass a different
 * RuleEvaluator (for example a client for the server MBEL endpoint) to keep
 * behavior aligned with production without changing the renderer.
 */

import {
  type ExpressionContext,
  type RuleEvaluator,
  safeRuleEvaluator,
} from "./expression.ts";
import type {
  FieldAccess,
  FieldPermission,
  FieldState,
  FormRule,
  WorkflowForm,
} from "./types.ts";

export interface RuleFieldState {
  hidden: boolean;
  required: boolean;
  readonly: boolean;
  value?: unknown;
  valueRuleId?: string;
}

export interface RuleEvaluation {
  fields: Record<string, RuleFieldState>;
  errors: Array<{ ruleId: string; message: string }>;
}

export interface RuleEvaluationOptions {
  evaluator?: RuleEvaluator;
  context?: Partial<ExpressionContext>;
}

function emptyState(): RuleFieldState {
  return { hidden: false, required: false, readonly: false };
}

/** Evaluate every rule against current form values. */
export function evaluateRules(
  form: WorkflowForm,
  data: Record<string, unknown>,
  options: RuleEvaluationOptions = {},
): RuleEvaluation {
  const evaluator = options.evaluator ?? safeRuleEvaluator;
  const context: ExpressionContext = {
    ...options.context,
    form: data,
  };
  const fields: Record<string, RuleFieldState> = {};
  const errors: RuleEvaluation["errors"] = [];
  const rules = [...(form.rules ?? [])].sort(
    (left, right) => (left.priority ?? 100) - (right.priority ?? 100),
  );

  for (const rule of rules) {
    const state = (fields[rule.target] ??= emptyState());
    let result: unknown;
    try {
      result = evaluator.evaluate(rule.expression, context);
    } catch (error) {
      errors.push({
        ruleId: rule.id,
        message: error instanceof Error ? error.message : String(error),
      });
      continue;
    }

    switch (rule.effect) {
      case "visible":
        if (!result) state.hidden = true;
        break;
      case "required":
        if (result) state.required = true;
        break;
      case "readonly":
        if (result) state.readonly = true;
        break;
      case "value":
        state.value = result;
        state.valueRuleId = rule.id;
        break;
    }
  }

  return { fields, errors };
}

/** Convert the API FieldPermission object (or a plain access string). */
export function normalizeFieldAccess(
  permission: FieldPermission | FieldAccess | undefined,
): FieldAccess | undefined {
  if (!permission) return undefined;
  if (typeof permission === "string") return permission;
  if (!permission.visible) return "hidden";
  return permission.readonly ? "read" : "edit";
}

/** Merge contract permissions, static x-wf flags and computed rules. */
export function resolveFieldState(
  access: FieldAccess | undefined,
  permission: FieldPermission | undefined,
  rule: RuleFieldState | undefined,
  staticReadonly = false,
): FieldState {
  const normalized = normalizeFieldAccess(access ?? permission) ?? "edit";
  const hidden = normalized === "hidden" || Boolean(rule?.hidden);
  return {
    access: normalized,
    hidden,
    readonly: hidden || normalized === "read" || staticReadonly || Boolean(rule?.readonly),
    required: !hidden && (Boolean(rule?.required) || Boolean(permission?.required)),
  };
}

/** Remove hidden values before local validation or submission. */
export function clearHiddenValues(
  data: Record<string, unknown>,
  hiddenFields: Iterable<string>,
): { data: Record<string, unknown>; removed: string[] } {
  const next: Record<string, unknown> = { ...data };
  const removed: string[] = [];
  for (const field of hiddenFields) {
    if (field in next) {
      delete next[field];
      removed.push(field);
    }
  }
  return { data: next, removed };
}

/** Apply value rules without mutating the input. */
export function applyRuleValues(
  data: Record<string, unknown>,
  fields: Record<string, RuleFieldState>,
): { data: Record<string, unknown>; changed: string[] } {
  const next = { ...data };
  const changed: string[] = [];
  for (const [field, state] of Object.entries(fields)) {
    if (state.value === undefined || state.hidden) continue;
    if (JSON.stringify(next[field]) !== JSON.stringify(state.value)) {
      next[field] = state.value;
      changed.push(field);
    }
  }
  return { data: next, changed };
}

export interface SubmissionOptions {
  hidden?: Iterable<string>;
  /** When set, only these fields are submitted (approval field patches). */
  editable?: Iterable<string>;
}

/** Produce a clean payload: hidden fields removed, optionally edit-only. */
export function prepareSubmission(
  data: Record<string, unknown>,
  options: SubmissionOptions = {},
): { data: Record<string, unknown>; removed: string[] } {
  const hidden = new Set(options.hidden ?? []);
  const editable = options.editable ? new Set(options.editable) : null;
  const next: Record<string, unknown> = {};
  const removed: string[] = [];

  for (const [key, value] of Object.entries(data)) {
    if (hidden.has(key)) {
      removed.push(key);
      continue;
    }
    if (editable && !editable.has(key)) continue;
    next[key] = value;
  }

  return { data: next, removed };
}

function equal(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Changed fields only, restricted to the caller's editable fields. */
export function diffFormData(
  original: Record<string, unknown>,
  current: Record<string, unknown>,
  editable?: Iterable<string>,
): Record<string, unknown> {
  const allowed = editable ? new Set(editable) : null;
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(current)) {
    if (allowed && !allowed.has(key)) continue;
    if (!equal(original[key], value)) patch[key] = value;
  }
  return patch;
}

/** All fields referenced by the layout, de-duplicated and in layout order. */
export function layoutFields(form: WorkflowForm): string[] {
  const seen = new Set<string>();
  const fields: string[] = [];
  for (const item of form.uiSchema.layout ?? []) {
    for (const field of item.fields ?? []) {
      if (!seen.has(field)) {
        seen.add(field);
        fields.push(field);
      }
    }
  }
  return fields;
}
