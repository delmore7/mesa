/**
 * MBEL 错误码归一（与 @workflow/expression-mbel 的 codeFromMessage 保持一致）。
 *
 * 独立成模块的原因：kernel.ts（一致性语料闸门）与 bridge.ts 都要映射错误码，
 * 而两者不能互相 import（kernel ← bridge 是既有方向）。本文件零依赖。
 */

export type MbelErrorCode =
  | "EXPR_SYNTAX"
  | "EXPR_UNKNOWN_NAME"
  | "EXPR_UNKNOWN_FUNCTION"
  | "EXPR_ARITY"
  | "EXPR_FUNCTION_BODY"
  | "EXPR_TYPE_ERROR"
  | "EXPR_UNDEFINED_VALUE"
  | "EXPR_NON_FINITE"
  | "EXPR_BUDGET_EXCEEDED"
  | "EXPR_TIMEOUT"
  | "EXPR_PROTOCOL_ERROR";

export function codeFromMessage(message: string): MbelErrorCode {
  // 函数注册失败的消息统一以 `function "name": ` 开头（P2）。必须最先判：
  // 体内可能是类型错，但那是**定义错误**，不能被校验器当成占位 env 的类型假象放过。
  if (/^function "/.test(message)) return "EXPR_FUNCTION_BODY";
  if (/unknown function|function .* is not defined/i.test(message)) return "EXPR_UNKNOWN_FUNCTION";
  if (/invalid number of arguments|wrong number of arguments/i.test(message)) return "EXPR_ARITY";
  if (/unknown name/i.test(message)) return "EXPR_UNKNOWN_NAME";
  if (/mismatched types|invalid operation|expected .* got|requires/i.test(message)) return "EXPR_TYPE_ERROR";
  if (/memory budget|too deep|depth exceeded|step budget|range|recursion/i.test(message)) return "EXPR_BUDGET_EXCEEDED";
  if (/parse error|unexpected|unterminated|syntax/i.test(message)) return "EXPR_SYNTAX";
  if (/illegal cast/i.test(message)) return "EXPR_PROTOCOL_ERROR";
  return "EXPR_PROTOCOL_ERROR";
}
