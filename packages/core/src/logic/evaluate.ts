/**
 * 规则求值（business-logic.md §3.2）：judge（有序分支，首个命中胜出）与 compute。
 *
 * 求值与数据源完全无关（铁律 9）：wasm 只吃 JSON env，对 PG/REST/Mock 一视同仁。
 * env 顶层键必须 ⊆ 规则声明的 inputs（校验器强制；运行期多余键无害，缺失键报 unknown name）。
 *
 * `functions` 是项目的表达式函数集（functions.json）。省略 = 只认内置函数
 * （与引入 UDF 之前完全一致），因此老调用方无需改动。
 */
import { evalMbelSync, MbelError } from "../mbel/bridge.ts";
import type { MbelFunctions } from "../mbel/functions.ts";
import type { RuleSpec } from "./types.ts";

export interface JudgeOutcome {
  hit: boolean;
  /** 命中分支的 then（或 default） */
  conclusion?: unknown;
  /** 命中分支的 when 文本（排障用） */
  matchedWhen?: string;
}

/** judge：有序命中，首个命中胜出；全部落空取 default */
export function evaluateJudge(
  rule: RuleSpec,
  env: Record<string, unknown>,
  functions?: MbelFunctions | null,
): JudgeOutcome {
  for (const branch of rule.rules ?? []) {
    if (evalMbelSync(branch.when, env, functions) === true) {
      return { hit: true, conclusion: branch.then, matchedWhen: branch.when };
    }
  }
  if (rule.default !== undefined) return { hit: true, conclusion: rule.default, matchedWhen: "default" };
  return { hit: false };
}

/** compute：单一表达式求值 */
export function evaluateCompute(
  rule: RuleSpec,
  env: Record<string, unknown>,
  functions?: MbelFunctions | null,
): unknown {
  if (typeof rule.expr !== "string") {
    throw new MbelError("EXPR_SYNTAX", `compute 规则 ${rule.id} 缺少 expr`);
  }
  return evalMbelSync(rule.expr, env, functions);
}

/** 按规则集（bundle.rules）求值；kind 自动判定 */
export function evaluateRule(
  rule: RuleSpec,
  env: Record<string, unknown>,
  functions?: MbelFunctions | null,
): JudgeOutcome | { value: unknown } {
  return rule.kind === "compute"
    ? { value: evaluateCompute(rule, env, functions) }
    : evaluateJudge(rule, env, functions);
}
