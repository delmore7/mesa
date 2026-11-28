import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Injectable } from "@nestjs/common";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import {
  expressionProblems,
  inspectDefinition,
  type ValidationIssue,
  type WorkflowDefinition,
  type WorkflowForm,
} from "@workflow/engine";

export interface ContractValidationResult {
  valid: boolean;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  checkedAt: string;
  contentHash: string;
}

const DEFINITION_ID = "https://workflow.dev/schemas/workflow-definition.schema.json";
const FORM_ID = "https://workflow.dev/schemas/workflow-form.schema.json";
const EXPRESSION_ID = "https://workflow.dev/schemas/workflow-expression.schema.json";

@Injectable()
export class ContractValidationService {
  private readonly ajv: Ajv2020;

  constructor() {
    this.ajv = new Ajv2020({ allErrors: true, strict: false, validateFormats: true });
    addFormats(this.ajv);
    const dir = this.findSchemasDir();
    for (const file of [
      "workflow-expression.schema.json",
      "workflow-form.schema.json",
      "workflow-definition.schema.json",
    ]) {
      this.ajv.addSchema(JSON.parse(readFileSync(join(dir, file), "utf8")));
    }
  }

  validateDefinition(
    definition: WorkflowDefinition,
    contentHash: string,
  ): ContractValidationResult {
    const errors: ValidationIssue[] = [];
    const warnings: ValidationIssue[] = [];
    const validate = this.ajv.getSchema(DEFINITION_ID);
    if (!validate || !validate(definition)) {
      for (const error of validate?.errors ?? []) {
        errors.push({
          path: error.instancePath || "/",
          code: error.keyword.toUpperCase(),
          message: error.message ?? "Invalid definition",
          severity: "error",
        });
      }
    }
    for (const problem of inspectDefinition(definition)) {
      errors.push({
        path: problem.nodeId ? `/nodes/${problem.nodeId}` : "/",
        code: problem.code,
        message: problem.message,
        nodeId: problem.nodeId,
        severity: "error",
      });
    }
    for (const warning of this.expressionWarnings(definition)) warnings.push(warning);
    return this.result(errors, warnings, contentHash);
  }

  validateForm(form: WorkflowForm, contentHash: string): ContractValidationResult {
    const errors: ValidationIssue[] = [];
    const warnings: ValidationIssue[] = [];
    const validate = this.ajv.getSchema(FORM_ID);
    if (!validate || !validate(form)) {
      for (const error of validate?.errors ?? []) {
        errors.push({
          path: error.instancePath || "/",
          code: error.keyword.toUpperCase(),
          message: error.message ?? "Invalid form",
          severity: "error",
        });
      }
    }
    try {
      const dataSchema = new Ajv2020({ strict: false, allErrors: true, validateFormats: true });
      addFormats(dataSchema);
      dataSchema.compile(form.jsonSchema);
    } catch (error) {
      errors.push({
        path: "/jsonSchema",
        code: "INVALID_JSON_SCHEMA",
        message: (error as Error).message,
        severity: "error",
      });
    }
    const properties = (form.jsonSchema.properties ?? {}) as Record<string, unknown>;
    for (const [index, item] of (form.uiSchema.layout ?? []).entries()) {
      for (const field of (item.fields as string[] | undefined) ?? []) {
        if (!(field in properties)) {
          errors.push({
            path: `/uiSchema/layout/${index}`,
            code: "UNKNOWN_LAYOUT_FIELD",
            message: `Layout references unknown field '${field}'`,
            field,
            severity: "error",
          });
        }
      }
    }
    for (const rule of form.rules ?? []) {
      for (const problem of expressionProblems(rule.expression.source)) {
        warnings.push({
          path: `/${rule.target}`,
          code: problem.code,
          message: `Rule '${rule.id}' uses an expression the current evaluator does not support: ${problem.message}`,
          field: rule.target,
          expressionId: rule.id,
          severity: "warning",
        });
      }
    }
    return this.result(errors, warnings, contentHash);
  }

  private expressionWarnings(definition: WorkflowDefinition): ValidationIssue[] {
    const warnings: ValidationIssue[] = [];
    for (const [key, expression] of Object.entries(definition.settings ?? {})) {
      if (key !== "title" && key !== "summary") continue;
      const value = expression as { source?: string } | undefined;
      if (!value?.source) continue;
      for (const problem of expressionProblems(value.source)) {
        warnings.push({
          path: `/settings/${key}`,
          code: problem.code,
          message: problem.message,
          severity: "warning",
        });
      }
    }
    for (const edge of definition.edges) {
      if (!edge.condition) continue;
      for (const problem of expressionProblems(edge.condition.source)) {
        warnings.push({
          path: `/edges/${edge.id}/condition`,
          code: problem.code,
          message: problem.message,
          severity: "warning",
        });
      }
    }
    return warnings;
  }

  private result(
    errors: ValidationIssue[],
    warnings: ValidationIssue[],
    contentHash: string,
  ): ContractValidationResult {
    return {
      valid: errors.length === 0,
      errors,
      warnings,
      checkedAt: new Date().toISOString(),
      contentHash,
    };
  }

  private findSchemasDir(): string {
    const candidates = [process.cwd(), resolve(__dirname, "../../..")];
    for (const candidate of candidates) {
      let current = candidate;
      while (true) {
        const dir = join(current, "contracts/schemas");
        if (existsSync(join(dir, "workflow-definition.schema.json"))) return dir;
        const parent = dirname(current);
        if (parent === current) break;
        current = parent;
      }
    }
    throw new Error("Cannot locate contracts/schemas. Run from the repository root.");
  }
}
