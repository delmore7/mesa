/**
 * MBEL 一致性语料（dsl-testing-and-formal.md §3.5 / F4）：内核加载即跑，任一不符 → 拒载。
 *
 * 这不是上游的 3,360 条差分对拍（那是内核作者对 JS 语义的验证）；这里是**本平台**
 * 依赖的语义锚点——wasm 换版本时，语料必须全绿（或同一 PR 内显式更新并说明理由）。
 * 语料同时记录「文档宣称但产物不符」的行为（如 count() 对数组报错、谓词必须 .field 形态），
 * 防止升级时这些差异悄悄漂移。锚点基线：v0.3.7（commit 0cf0b904），2026-10-30 实测。
 */
import { codeFromMessage, type MbelErrorCode } from "./errorCodes.ts";

export interface ConformanceCase {
  name: string;
  expr: string;
  env?: Record<string, unknown>;
  /** 期望求值结果（canonical JSON 比较） */
  value?: unknown;
  /** 期望求值失败（MbelErrorCode） */
  errorCode?: MbelErrorCode;
  /** 期望失败消息包含该串（错误码映射噪音大时用消息锚点） */
  errorContains?: string;
  /** 期望结果是一个有限整数（now() 等与时基有关的值不锚定具体数字） */
  isInteger?: boolean;
}

export const MBEL_CONFORMANCE: readonly ConformanceCase[] = [
  // ---- 算术（standard 方言：类型化，不做隐式转换）----
  { name: "int 加法", expr: "1 + 2", value: 3 },
  { name: "float 加法", expr: "1.5 + 2", value: 3.5 },
  { name: "字符串拼接", expr: '"a" + "b"', value: "ab" },
  { name: "int + string 是类型错误（方言锁定 standard 的锚点）", expr: '1 + "a"', errorCode: "EXPR_TYPE_ERROR" },
  { name: "除法得 float", expr: "10 / 4", value: 2.5 },
  { name: "取模", expr: "7 % 3", value: 1 },
  { name: "科学计数", expr: "1e3", value: 1000 },
  { name: "一元负号", expr: "-x", env: { x: 5 }, value: -5 },
  { name: "string * int 是类型错误", expr: "'x' * 3", errorCode: "EXPR_TYPE_ERROR" },

  // ---- 比较 / 逻辑 ----
  { name: "优先级", expr: "2 * 3 + 1 == 7", value: true },
  { name: "与/或", expr: "true && false || true", value: true },
  { name: "非", expr: "!(1 > 2)", value: true },
  { name: "链式区间", expr: "x >= 1 && x <= 10", env: { x: 10 }, value: true },
  { name: "字符串大小写敏感", expr: "'A' == 'a'", value: false },
  { name: "null 相等", expr: "null == null", value: true },

  // ---- 成员 / 下标 / 未定义 ----
  { name: "成员访问", expr: "x.y", env: { x: { y: 5 } }, value: 5 },
  { name: "数组下标", expr: "x.items[0]", env: { x: { items: [1, 2] } }, value: 1 },
  { name: "字面量数组下标", expr: "[1, 2, 3][1]", value: 2 },
  { name: "字符串键", expr: "x['key']", env: { x: { key: "v" } }, value: "v" },
  { name: "first().成员", expr: "first(items).n", env: { items: [{ n: "a" }] }, value: "a" },
  { name: "未定义名 → $undef", expr: "missing", errorCode: "EXPR_UNDEFINED_VALUE" },
  { name: "未定义链 → $undef", expr: "missing.deep", errorCode: "EXPR_UNDEFINED_VALUE" },
  { name: "对象缺键 → $undef", expr: "x.missingNoFallback", env: { x: {} }, errorCode: "EXPR_UNDEFINED_VALUE" },
  { name: "未知名参与运算 → 类型错误", expr: "ghost + 1", errorCode: "EXPR_TYPE_ERROR" },

  // ---- 三元 / 空值合并 ----
  { name: "三元", expr: "1 > 0 ? 'y' : 'n'", value: "y" },
  { name: "?? 兜底", expr: "x ?? 5", value: 5 },

  // ---- 字符串 / 正则 ----
  { name: "matches（RE2）", expr: "'hello' matches '^h.*o$'", value: true },
  { name: "string() 转换", expr: "'v' + string(1)", value: "v1" },
  { name: "upper", expr: "upper('ab')", value: "AB" },
  { name: "split 管道", expr: "'a,b,c' | split(',')", value: ["a", "b", "c"] },

  // ---- 日期 / 时间（时区语义与单位表见 docs/formal/SEMANTICS.md §2.4、enterprise-hardening.md §3）----
  { name: "date() epoch 锚点", expr: 'date("2024-01-01")', value: 1704067200000000000 },
  { name: "date() 纯日期 = 当日 00:00:00Z（UTC，不是本地时区）", expr: 'date("2024-01-02")', value: 1704153600000000000 },
  { name: "date() 带偏移字符串归一到 UTC 时刻（08:00+08:00 = 00:00Z）", expr: 'date("2024-01-01T08:00:00+08:00")', value: 1704067200000000000 },
  { name: "date 日期差 = 24h（一天必须写 24h，UTC 域无 DST）", expr: 'date("2024-01-02") - date("2024-01-01") == duration("24h")', value: true },
  { name: "date + duration 加法", expr: 'date("2024-01-01") + duration("8h")', value: 1704096000000000000 },
  { name: "duration() 纳秒", expr: 'duration("1h")', value: 3600000000000 },
  { name: "duration 无天单位（文档未载的产物语义；一天写 24h）", expr: 'duration("1d")', errorContains: "invalid duration" },
  { name: "now() 是整数（不锚定值——与时基有关；时间规则请显式传参）", expr: "now()", isInteger: true },

  // ---- 区间 / 集合（谓词必须是 .field 形态——文档宣称的裸 `.` 算术在本产物不支持）----
  { name: "区间 ..", expr: "1..3", value: [1, 2, 3] },
  { name: "sum", expr: "sum(arr)", env: { arr: [1, 2, 3] }, value: 6 },
  { name: "len（数组计数用 len，count 不支持数组）", expr: "len(arr)", env: { arr: [1, 2, 3] }, value: 3 },
  { name: "count 对数组报错（本产物语义；文档宣称相反）", expr: "count(arr)", env: { arr: [1, 2, 3] }, errorContains: "count" },
  { name: "map 具名形态", expr: "map(items, .price)", env: { items: [{ price: 1 }, { price: 3 }] }, value: [1, 3] },
  { name: "map 管道形态", expr: "items | map(.price)", env: { items: [{ price: 1 }, { price: 3 }] }, value: [1, 3] },
  {
    name: "filter 具名形态",
    expr: "filter(items, .price > 1)",
    env: { items: [{ price: 1, n: "a" }, { price: 3, n: "b" }] },
    value: [{ price: 3, n: "b" }],
  },
  {
    name: "相对过滤 items[.price <= 2]",
    expr: "items[.price <= 2]",
    env: { items: [{ price: 1 }, { price: 3 }, { price: 2 }] },
    value: [{ price: 1 }, { price: 2 }],
  },
  { name: "管道链 map→sum", expr: "items | map(.price) | sum()", env: { items: [{ price: 1 }, { price: 2 }, { price: 3 }] }, value: 6 },
  {
    name: "groupBy",
    expr: "groupBy(items, .dept)",
    env: { items: [{ dept: "a" }, { dept: "b" }] },
    value: { a: [{ dept: "a" }], b: [{ dept: "b" }] },
  },
  { name: "keys", expr: "keys(m)", env: { m: { a: 1, b: 2 } }, value: ["a", "b"] },
  { name: "values", expr: "values(m)", env: { m: { a: 1, b: 2 } }, value: [1, 2] },
  { name: "join", expr: "join(items | map(.n), '-')", env: { items: [{ n: "a" }, { n: "b" }] }, value: "a-b" },
  { name: "min / max", expr: "min(arr) + max(arr)", env: { arr: [3, 1, 2] }, value: 4 },
  { name: "abs / round / floor", expr: "abs(0 - 5) + round(1.6) + floor(1.9)", value: 8 },

  // ---- 错误形状 ----
  { name: "语法错误", expr: "1 +", errorCode: "EXPR_SYNTAX" },
  { name: "管道后非调用", expr: "arr | contains(2)", env: { arr: [1, 2] }, errorCode: "EXPR_SYNTAX" },
];

/** 深嵌套预算探针（MBEL 自带；超限报 EXPR_BUDGET_EXCEEDED） */
export const MBEL_NESTING_PROBE_DEPTH = 600;

export class MbelConformanceError extends Error {
  override name = "MbelConformanceError";
  readonly failures: string[];
  constructor(failures: string[]) {
    super(
      `MBEL 一致性语料不通过（${failures.length} 条）——拒绝加载，不做降级求值：\n  ` +
        failures.slice(0, 5).join("\n  ") +
        (failures.length > 5 ? `\n  …其余 ${failures.length - 5} 条` : ""),
    );
    this.failures = failures;
  }
}

interface RawShape {
  $error?: string;
  $undef?: boolean;
  $inf?: boolean;
  $nan?: boolean;
}

function canonical(value: unknown): string {
  return JSON.stringify(value === undefined ? null : value) ?? "undefined";
}

/**
 * 跑语料。rawEval 由宿主提供（kernel.boot 传 wasm 原生导出，verify 脚本传桥接层），
 * 返回原始 JSON 字符串结果（成功为值，失败为 $error/$undef/$inf/$nan 形状）。
 * 返回失败清单（空 = 全绿）。深嵌套探针由调用方另行执行（需要构造超限表达式）。
 */
export function runConformance(rawEval: (source: string, envJson: string) => string): string[] {
  const failures: string[] = [];
  for (const testCase of MBEL_CONFORMANCE) {
    const label = `语料「${testCase.name}」`;
    let raw: string;
    try {
      raw = rawEval(testCase.expr, JSON.stringify(testCase.env ?? {}));
    } catch (error) {
      failures.push(`${label} 求值宿主异常：${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      failures.push(`${label} 内核返回非 JSON：${raw.slice(0, 80)}`);
      continue;
    }
    const isShape = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
    const shape = isShape ? (parsed as RawShape) : undefined;
    // 失败形状归一：$error → 按消息映射；$undef/$inf/$nan → 固定码（与 bridge.interpret 同口径）
    let failCode: MbelErrorCode | undefined;
    let failMessage: string | undefined;
    if (typeof shape?.$error === "string") {
      failCode = codeFromMessage(shape.$error);
      failMessage = shape.$error;
    } else if (shape?.$undef === true) {
      failCode = "EXPR_UNDEFINED_VALUE";
      failMessage = "$undef";
    } else if (shape?.$inf === true || shape?.$nan === true) {
      failCode = "EXPR_NON_FINITE";
      failMessage = raw;
    }

    if (testCase.errorCode !== undefined || testCase.errorContains !== undefined) {
      if (failMessage === undefined) {
        failures.push(`${label} 期望失败，实际成功：${raw.slice(0, 80)}`);
        continue;
      }
      if (testCase.errorCode !== undefined && failCode !== testCase.errorCode) {
        failures.push(`${label} 期望错误码 ${testCase.errorCode}，实际 ${failCode}（${failMessage}）`);
      } else if (testCase.errorContains !== undefined && !failMessage.includes(testCase.errorContains)) {
        failures.push(`${label} 错误消息不含「${testCase.errorContains}」：${failMessage}`);
      }
      continue;
    }
    if (failMessage !== undefined) {
      failures.push(`${label} 意外失败（${failCode}）：${failMessage}`);
      continue;
    }
    if (testCase.isInteger === true) {
      if (typeof parsed !== "number" || !Number.isFinite(parsed) || !Number.isInteger(parsed)) {
        failures.push(`${label} 期望有限整数，实际 ${raw.slice(0, 40)}`);
      }
      continue;
    }
    if (canonical(parsed) !== canonical(testCase.value)) {
      failures.push(`${label} 期望 ${canonical(testCase.value)}，实际 ${canonical(parsed)}`);
    }
  }
  return failures;
}
