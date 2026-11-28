/** Form contract types derived from workflow-form.schema.json (v1.0). */

export type JsonSchemaType =
  | "object"
  | "string"
  | "number"
  | "integer"
  | "boolean"
  | "array"
  | "null";

export interface JsonSchema {
  type?: JsonSchemaType | JsonSchemaType[];
  title?: string;
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  const?: unknown;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  format?: string;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  additionalProperties?: boolean | JsonSchema;
  /** Field metadata extension carried on each property schema. */
  "x-wf"?: FieldUi;
}

export type WidgetName =
  | "input"
  | "textarea"
  | "number"
  | "date"
  | "select"
  | "multiSelect"
  | "radio"
  | "checkbox"
  | "person"
  | "orgUnit"
  | "attachment"
  | "image"
  | "formula"
  | "description"
  | "detailTable"
  | "dateRange"
  | "time";

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface FieldUi {
  widget?: WidgetName | string;
  label?: string;
  placeholder?: string;
  help?: string;
  dictCode?: string;
  options?: SelectOption[];
  person?: {
    multiple?: boolean;
    scope?: "all" | "roles" | "orgUnit";
    roles?: string[];
  };
  attachment?: {
    maxCount?: number;
    maxSizeMb?: number;
    accept?: string;
  };
  detailTable?: {
    columns?: DetailTableColumn[];
  };
  formula?: FormRule["expression"];
  readonly?: boolean;
  hidden?: boolean;
  colspan?: number;
}

export interface DetailTableColumn {
  key: string;
  label: string;
  type: "text" | "number" | "date" | "select";
  required?: boolean;
  placeholder?: string;
  options?: SelectOption[];
}

export interface LayoutItem {
  type: "section" | "row" | "divider";
  title?: string;
  description?: string;
  columns?: number;
  fields?: string[];
}

export interface RuleExpression {
  schemaVersion: "1.0";
  dialect: "standard";
  source: string;
  resultType: "boolean" | "int" | "float" | "string" | "array" | "map" | "any";
  description?: string;
  functionsVersion?: string;
}

export type RuleEffect = "visible" | "required" | "readonly" | "value";

export interface FormRule {
  id: string;
  target: string;
  effect: RuleEffect;
  expression: RuleExpression;
  message?: string;
  priority?: number;
}

export interface WorkflowForm {
  schemaVersion: "1.0";
  key: string;
  name: string;
  version: string;
  description?: string;
  jsonSchema: JsonSchema;
  uiSchema: { layout: LayoutItem[] };
  rules?: FormRule[];
  settings?: {
    clearHiddenValues?: boolean;
    validateOn?: "change" | "blur" | "submit";
  };
}

/** Field access is the caller's effective permission for one field. */
export type FieldAccess = "edit" | "read" | "hidden";

/** FieldPermission as returned by GET /v1/instances/{id}/form. */
export interface FieldPermission {
  visible: boolean;
  readonly: boolean;
  required: boolean;
}

export interface ValidationIssue {
  path: string;
  code: string;
  message: string;
  severity?: "error" | "warning";
}

export interface PersonOption {
  id: string;
  name: string;
  subtitle?: string;
}

export interface DictionaryMap {
  [code: string]: SelectOption[];
}

/** Resolved dictionary/select option supplied by the host application. */
export interface LookupOption {
  value: unknown;
  label: string;
  disabled?: boolean;
}

/** Minimal person shape shared between lookup results and select options. */
export interface LookupUser {
  id: string;
  name: string;
}

/** Flattened organization option for person filtering. */
export interface LookupOrgUnit {
  id: string;
  name: string;
  depth: number;
}

export interface LookupAttachment {
  id: string;
  name: string;
  mimeType?: string;
  size?: number;
}

/**
 * Optional host lookups. The renderer stays usable without them: raw values
 * are displayed and the built-in select fallbacks are used instead.
 */
export interface FormLookups {
  dictionary?: (code: string) => Promise<LookupOption[]>;
  users?: (ids: string[]) => Promise<LookupUser[]>;
  searchUsers?: (query: string, orgUnitId?: string) => Promise<LookupUser[]>;
  orgUnits?: () => Promise<LookupOrgUnit[]>;
  uploadAttachment?: (file: File, fieldId?: string) => Promise<LookupAttachment>;
  attachments?: (ids: string[]) => Promise<LookupAttachment[]>;
  downloadAttachment?: (id: string) => Promise<void>;
}

export interface FieldState {
  access: FieldAccess;
  required: boolean;
  readonly: boolean;
  hidden: boolean;
}
