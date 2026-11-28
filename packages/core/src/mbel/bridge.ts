/**
 * MBEL 桥接：错误形状映射 + env 组装 + 求值/定义期检查 API（business-logic.md §3.2.2 / §7）。
 *
 * wasm 的求值结果是一段 JSON 字符串，成功为值本身，失败为四种标记形状：
 *   {"$error":"…"} / {"$undef":true} / {"$inf":true} / {"$nan":true}
 * 本文件把它们映射成结构化 MbelError（错误码表照抄 @workflow/expression-mbel 的
 * codeFromMessage，保证两端错误语义一致），并把 env 序列化成 wasm 需要的 JSON。
 *
 * 求值本身是**同步**的（wasm 导出即同步函数），异步的只有加载——所以这里提供
 * `evalMbelSync`（内核就绪后可同步求值）与 `ensureMbel`（懒加载入口）。
 */
import { getKernelSync, loadKernel, isKernelReady } from "./kernel.ts";
import { codeFromMessage, type MbelErrorCode } from "./errorCodes.ts";
import { functionsForSource, type MbelFunctions } from "./functions.ts";

export type { MbelErrorCode };
export type { MbelFunctionDef, MbelFunctions, FunctionsParseResult } from "./functions.ts";
export { functionsForSource, MBEL_RESERVED_NAMES, parseFunctionsFile, usesUserFunctions } from "./functions.ts";

export { astTree, collectRefs } from "./refs.ts";
export {
  isKernelReady,
  kernelLoadError,
  kernelLoadPending,
  kernelStateRevision,
  loadKernel,
  resetKernel,
  setWasmBytesLoader,
  subscribeKernel,
  KernelNotReadyError,
  MBEL_BROWSER_MINIMUM,
  MBEL_VERSION,
  MBEL_WASM_SHA256,
} from "./kernel.ts";

/** 与 @workflow/expression-mbel 的错误码表一致（映射实现在 errorCodes.ts，kernel 语料共用） */
export class MbelError extends Error {
  override name = "MbelError";
  readonly code: MbelErrorCode;
  constructor(code: MbelErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}


interface RawShape {
  $error?: string;
  $undef?: boolean;
  $inf?: boolean;
  $nan?: boolean;
}

/**
 * 剥掉 compile 模式的 caret block（mbel-numeric-review-feedback.md §1 ④）。
 *
 * 内核的编译错误形如 `unexpected token (1:8)\n | a && \n |        ^`：定位很有用，
 * 但 `modu check` / `logic_apply` 会把这条消息逐条嵌进 JSON 与终端输出里，多行 block
 * 会把一张表撑散。只留第一行（含 `(L:C)` 定位），后缀丢弃；错误码映射走子串正则，
 * 不受影响（`codeFromMessage` 的输入仍是原文，剥离只作用于**展示**消息）。
 */
export function stripCaretBlock(message: string): string {
  const index = message.indexOf("\n | ");
  return index === -1 ? message : message.slice(0, index).trimEnd();
}

/** 把 wasm 原始 JSON 结果转成 { value } 或抛 MbelError */
function interpret(raw: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new MbelError("EXPR_PROTOCOL_ERROR", `求值内核返回了非 JSON 输出：${raw.slice(0, 120)}`);
  }
  if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
    const shape = parsed as RawShape;
    if (typeof shape.$error === "string") {
      throw new MbelError(codeFromMessage(shape.$error), stripCaretBlock(shape.$error));
    }
    if (shape.$undef === true) {
      throw new MbelError("EXPR_UNDEFINED_VALUE", "表达式引用了未定义的值（$undef）");
    }
    if (shape.$inf === true) {
      throw new MbelError("EXPR_NON_FINITE", "表达式求值结果为无穷（$inf）：业务判定不允许非有限数");
    }
    if (shape.$nan === true) {
      throw new MbelError("EXPR_NON_FINITE", "表达式求值结果为 NaN（$nan）：业务判定不允许非有限数");
    }
  }
  return parsed;
}

/** env 必须能整体序列化为 JSON（wasm 只吃 JSON env；函数/BigInt/循环引用直接报错） */
function serializeEnv(env: Record<string, unknown>): string {
  try {
    return JSON.stringify(env) ?? "{}";
  } catch (error) {
    throw new MbelError(
      "EXPR_PROTOCOL_ERROR",
      `表达式 env 不可序列化（wasm 只接受 JSON env）：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * 同步求值（内核必须已就绪）。管道层（expr.ts 的 $expr）在渲染路径上调用。
 *
 * `functions` 是项目的表达式函数集（.modu/logic/functions.json）。只有表达式真的
 * 调用其中函数时才走 `eval_with_functions`，并且只注册其**可达子集**；其余表达式
 * 仍走最快路径 `eval_expr`。
 */
export function evalMbelSync(
  source: string,
  env: Record<string, unknown>,
  functions?: MbelFunctions | null,
): unknown {
  const kernel = getKernelSync();
  const envJson = serializeEnv(env);
  const subset = functions ? functionsForSource(source, functions) : null;
  if (subset) {
    return interpret(kernel.evalWithFunctions(source, envJson, subset.json, "eval"));
  }
  return interpret(kernel.evalExpr(source, envJson));
}

export interface MbelCheckOk {
  ok: true;
  type: string;
}
export interface MbelCheckFail {
  ok: false;
  code: MbelErrorCode;
  message: string;
}

/**
 * 定义期静态检查（保存规则时调用）。envShape 只需提供键（值可为 null），
 * 用途是让「unknown name」检查覆盖到真实入参。
 * 实现：先 eval_checked 原文抓错误；再包一层 `type(…)` 推断类型
 * （与 @workflow/expression-mbel 的 validate 同一做法）。
 */
export function checkMbel(
  source: string,
  envShape: Record<string, unknown> = {},
  functions?: MbelFunctions | null,
): MbelCheckOk | MbelCheckFail {
  const kernel = getKernelSync();
  // 子集只按**原始表达式**算一次；包 `type(…)` 后调用关系不变，沿用同一份 JSON。
  const subset = functions ? functionsForSource(source, functions) : null;
  const evalChecked = (text: string): string =>
    subset
      ? kernel.evalWithFunctions(text, serializeEnv(envShape), subset.json, "checked")
      : kernel.evalChecked(text, serializeEnv(envShape));
  try {
    const raw = evalChecked(source);
    const parsed = JSON.parse(raw) as RawShape | unknown;
    if (parsed !== null && typeof parsed === "object" && typeof (parsed as RawShape).$error === "string") {
      const message = (parsed as RawShape).$error as string;
      return { ok: false, code: codeFromMessage(message), message };
    }
  } catch (error) {
    if (error instanceof MbelError) return { ok: false, code: error.code, message: error.message };
    // wasm trap（理论上不会：封装固定传 engine）→ 当作协议错误，不吞
    return {
      ok: false,
      code: "EXPR_PROTOCOL_ERROR",
      message: `定义期检查异常：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const typed = JSON.parse(evalChecked(`type(${source})`)) as string | RawShape;
  const type = typeof typed === "string" ? typed : "unknown";
  return { ok: true, type };
}

/** dump_ast 原文（refs.ts 的底层；校验器做内联阈值扫描用） */
export function dumpMbelAst(source: string): string {
  return getKernelSync().dumpAst(source);
}

/** 懒加载入口：渲染层/校验器在首次遇到 $expr 时调用；幂等 */
export async function ensureMbel(): Promise<void> {
  if (!isKernelReady()) await loadKernel();
}
