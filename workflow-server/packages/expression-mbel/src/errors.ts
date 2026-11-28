export type ExpressionErrorCode =
  | "EXPR_SYNTAX"
  | "EXPR_UNKNOWN_NAME"
  | "EXPR_TYPE_ERROR"
  | "EXPR_UNDEFINED_VALUE"
  | "EXPR_NON_FINITE"
  | "EXPR_BUDGET_EXCEEDED"
  | "EXPR_TIMEOUT"
  | "EXPR_PROTOCOL_ERROR";

export interface ExpressionIssue {
  code: ExpressionErrorCode;
  message: string;
}

export interface ExpressionValidation {
  valid: boolean;
  inferredType: string;
  errors: ExpressionIssue[];
  warnings: ExpressionIssue[];
  normalizedSource: string | null;
  elapsedMicros: number;
}

export interface ExpressionEvaluation {
  value?: unknown;
  type: string;
  errors: ExpressionIssue[];
  elapsedMicros: number;
}

export interface ExecutionOptions {
  functions?: unknown;
  timeoutMs?: number;
}

/**
 * v0.5.0 起错误信封自带结构化 `$code`（上游 23 个声明码）。公开 API 的错误码面
 * 是 `EXPR_*`（openapi `ExpressionIssue.code` 枚举）——在此统一翻译，保持对外稳定；
 * 消息匹配（codeFromMessage）仅作为 v0.3.x 旧产物的回退。
 */
const STRUCTURED_CODE_MAP: Record<string, ExpressionErrorCode> = {
  PARSE_SYNTAX: "EXPR_SYNTAX",
  PARSE_EMPTY: "EXPR_SYNTAX",
  PARSE_TOO_LARGE: "EXPR_BUDGET_EXCEEDED",
  PARSE_TOO_DEEP: "EXPR_BUDGET_EXCEEDED",
  CHECK_TYPE: "EXPR_TYPE_ERROR",
  CHECK_UNKNOWN_NAME: "EXPR_UNKNOWN_NAME",
  CHECK_UNKNOWN_FUNCTION: "EXPR_UNKNOWN_NAME",
  CHECK_ARITY: "EXPR_TYPE_ERROR",
  CHECK_FUNC_BODY: "EXPR_SYNTAX",
  RUNTIME_TYPE: "EXPR_TYPE_ERROR",
  RUNTIME_UNKNOWN_CALL: "EXPR_UNKNOWN_NAME",
  RUNTIME_RECURSION: "EXPR_BUDGET_EXCEEDED",
  RUNTIME_BUDGET: "EXPR_BUDGET_EXCEEDED",
  HANDLE_UNKNOWN: "EXPR_PROTOCOL_ERROR",
  HANDLE_LIMIT: "EXPR_BUDGET_EXCEEDED",
  LIMITS_INVALID: "EXPR_PROTOCOL_ERROR",
  ENV_JSON: "EXPR_PROTOCOL_ERROR",
  FUNCS_JSON: "EXPR_PROTOCOL_ERROR",
  FUNCS_VERSION: "EXPR_PROTOCOL_ERROR",
  FUNCS_INVALID: "EXPR_PROTOCOL_ERROR",
  MODE_UNKNOWN: "EXPR_PROTOCOL_ERROR",
  ENGINE_UNKNOWN: "EXPR_PROTOCOL_ERROR",
  INTERNAL: "EXPR_PROTOCOL_ERROR",
};

export function codeFromMessage(message: string): ExpressionErrorCode {
  if (/unknown name/i.test(message)) return "EXPR_UNKNOWN_NAME";
  if (/mismatched types|invalid operation|expected .* got|requires/i.test(message)) {
    return "EXPR_TYPE_ERROR";
  }
  if (/memory budget|too deep|depth exceeded|step budget|range/i.test(message)) {
    return "EXPR_BUDGET_EXCEEDED";
  }
  if (/parse error|unexpected|unterminated|syntax/i.test(message)) return "EXPR_SYNTAX";
  if (/illegal cast/i.test(message)) return "EXPR_PROTOCOL_ERROR";
  return "EXPR_PROTOCOL_ERROR";
}

export function typeOf(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "object") return "map";
  if (typeof value === "boolean") return "boolean";
  if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
  if (typeof value === "string") return "string";
  return "undefined";
}

export function normalizeMbelType(name: string): string {
  if (name === "bool") return "boolean";
  if (name === "nil") return "null";
  return name;
}

export interface RawResult {
  value?: unknown;
  error?: ExpressionIssue;
  inferredType?: string;
}

export function normalizeRaw(raw: string): RawResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      error: {
        code: "EXPR_PROTOCOL_ERROR",
        message: `Evaluator returned non-JSON output: ${raw.slice(0, 200)}`,
      },
    };
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>;
    if (typeof record.$error === "string") {
      // v0.5.0 起错误信封附带结构化 $code——翻译到公开的 EXPR_* 码面；
      // 无 $code（v0.3.x 旧产物）时回退消息匹配。
      const code =
        typeof record.$code === "string"
          ? (STRUCTURED_CODE_MAP[record.$code] ?? codeFromMessage(record.$error))
          : codeFromMessage(record.$error);
      return {
        error: {
          code,
          message: record.$error.slice(0, 1024),
        },
      };
    }
    if (record.$undef === true) {
      return {
        error: { code: "EXPR_UNDEFINED_VALUE", message: "The expression referenced an undefined value" },
      };
    }
    if (record.$inf === true || record.$nan === true) {
      return {
        error: { code: "EXPR_NON_FINITE", message: "The expression produced a non-finite number" },
      };
    }
  }
  if (typeof parsed === "string") {
    return { inferredType: normalizeMbelType(parsed), value: parsed };
  }
  return { value: parsed };
}
