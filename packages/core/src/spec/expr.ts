/**
 * 值表达式求值（纯函数，无 React 依赖）。
 *
 * 支持的表达式（刻意保持**小且可静态分析**，避免退化成任意 JS）：
 *   { "$state": "/selection/orgId" }        读状态
 *   { "$event": "org" }                     读事件载荷（仅事件动作内可用）
 *   { "$template": "共 ${/total} 条" }       模板插值
 *   { "$cond": <expr>, "$then": a, "$else": b }  条件（存量兼容；新配置用 $expr 三元）
 *   { "$computed": "count", "args": {...} }  注册的纯函数
 *   { "$expr": "row.cod > params.cod",      MBEL 计算（business-logic.md §3.2.0）：
 *     "env": { "row": {…} } }                 env 必填且显式——管道先跑、计算后跑
 *
 * 职责划分：`$state/$signal/$event/$template` 是**管道**（值从哪来，纯取数无运算）；
 * `$expr` 是**计算**（这些值算出什么，由 MBEL wasm 求值，见 packages/core/src/mbel/）。
 *
 * 为什么不做任意 JS 表达式：可治理性。任意表达式需要依赖图 + 沙箱 + 难调试；
 * 声明式取值/条件/模板/具名函数足以覆盖低码场景，且能被静态校验（见 catalog.validate）。
 *
 * ⚠️ 未知的 `$` 键一律**报错**（business-logic.md §1.4 断言 1）。
 * 曾经的实现把拼错的算子（如 `$stat`）当普通对象原样返回，而 truthy() 对非空对象恒真
 * —— 条件永远成立、校验器不报错，是「上线后才发现」的事故模板。
 */

import { evalMbelSync } from "../mbel/bridge.ts";
import type { MbelFunctions } from "../mbel/functions.ts";
import { sampleNumber } from "../logic/numbering.ts";
import { dateAddValue, dateDiffValue, formatDateValue } from "../logic/dateFormat.ts";

/** 算子 -> 允许的修饰键（其余 $ 键一律报错） */
const EXPR_OPERATORS: Record<string, readonly string[]> = {
  $state: ["$default"],
  $signal: ["$default"],
  $event: [],
  $row: [],
  $t: ["default"],
  $template: [],
  $cond: ["$then", "$else"],
  $computed: [],
  $expr: ["env"],
  /** 读表单当前字段值（v2.12）：仅在表单内求值；表单外渲染期保留表达式对象交由表单内解析 */
  $form: [],
};

export interface EvalContext {
  /** 读状态（JSON-Pointer） */
  get: (path: string) => unknown;
  /** 事件载荷 */
  event?: Record<string, unknown> | undefined;
  /** 当前行（resource.list 的 derive 专用；页面级其他表达式不设） */
  row?: unknown;
  /** 页面文案词典（PageSpec.labels）；$t 用 */
  labels?: Record<string, string>;
  /** 当前表单字段值（DataForm/SubFormList 内求值 relation.filter 时注入） */
  form?: Record<string, unknown>;
  /** 项目表达式函数集（functions.json）；$expr 可调用其中函数 */
  functions?: MbelFunctions | null;
}

export type ComputedFn = (args: Record<string, unknown>, ctx: EvalContext) => unknown;

const computedRegistry = new Map<string, ComputedFn>();

export function registerComputed(name: string, fn: ComputedFn): void {
  computedRegistry.set(name, fn);
}

export function listComputed(): string[] {
  return [...computedRegistry.keys()].sort();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 是否是一个值表达式（含 `$` 前缀键） */
export function isExpr(value: unknown): value is Record<string, unknown> {
  if (!isPlainObject(value)) return false;
  return Object.keys(value).some((key) => key.startsWith("$"));
}

/** JSON-Pointer 读值："/a/b"；支持数组下标 */
export function readPath(root: unknown, path: string): unknown {
  if (!path || path === "/" || path === "") return root;
  const segments = path
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"));
  let current: unknown = root;
  for (const segment of segments) {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      const index = Number(segment);
      current = Number.isInteger(index) ? current[index] : undefined;
      continue;
    }
    if (typeof current === "object") {
      current = (current as Record<string, unknown>)[segment];
      continue;
    }
    return undefined;
  }
  return current;
}

/** 不可变写入：返回新的根对象（浅层复制路径上的每一级） */
export function writePath(
  root: Record<string, unknown>,
  path: string,
  value: unknown,
): Record<string, unknown> {
  const segments = path
    .split("/")
    .filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    return isPlainObject(value) ? { ...value } : root;
  }

  const clone = (node: unknown): Record<string, unknown> | unknown[] => {
    if (Array.isArray(node)) return [...node];
    if (isPlainObject(node)) return { ...node };
    return {};
  };

  const next = clone(root) as Record<string, unknown>;
  let cursor: Record<string, unknown> | unknown[] = next;

  for (let index = 0; index < segments.length - 1; index += 1) {
    const key = segments[index]!;
    const child = clone((cursor as Record<string, unknown>)[key]);
    (cursor as Record<string, unknown>)[key] = child;
    cursor = child;
  }

  const lastKey = segments[segments.length - 1]!;
  if (Array.isArray(cursor)) {
    const arrayIndex = Number(lastKey);
    if (Number.isInteger(arrayIndex)) cursor[arrayIndex] = value;
    else (cursor as unknown as Record<string, unknown>)[lastKey] = value;
  } else {
    (cursor as Record<string, unknown>)[lastKey] = value;
  }

  return next;
}

function interpolate(template: string, ctx: EvalContext): string {
  return template.replace(/\$\{([^}]+)\}/g, (_match, expression: string) => {
    const trimmed = expression.trim();
    const value = trimmed.startsWith("/") ? ctx.get(trimmed) : undefined;
    return value === null || value === undefined ? "" : String(value);
  });
}

/** 求值：字面量原样返回，表达式递归求值 */
export function resolveValue(value: unknown, ctx: EvalContext): unknown {
  if (!isExpr(value)) {
    // 普通对象/数组里也可能嵌表达式，需要深挖
    if (Array.isArray(value)) return value.map((item) => resolveValue(item, ctx));
    if (isPlainObject(value)) {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) out[key] = resolveValue(item, ctx);
      return out;
    }
    return value;
  }

  const expr = value as Record<string, unknown>;
  const keys = Object.keys(expr);
  const operators = keys.filter((key) => key in EXPR_OPERATORS);
  // 修饰键（$default/$then/$else）依附于主算子，不是独立算子——不在这里误杀。
  // 曾由此产生「$cond 带上 $then/$else、$state 带上 $default 在运行期必抛错，
  // 而静态校验器（exprKeyErrors）放行」的运行期/校验期不一致——DSL 测试首跑即抓到。
  const unknownKeys = keys.filter(
    (key) => key.startsWith("$") && !(key in EXPR_OPERATORS) && !EXPR_MODIFIER_KEYS.has(key),
  );
  if (unknownKeys.length > 0) {
    throw new Error(
      `未知的表达式算子：${unknownKeys.join("、")}。支持的算子：${Object.keys(EXPR_OPERATORS).join("、")}` +
        `（算子拼错曾会静默恒真——business-logic.md §1.4 断言 1，现在必须在此报错）`,
    );
  }
  if (operators.length > 1) {
    throw new Error(`一个值表达式只能有一个算子，实际：${operators.join("、")}`);
  }
  if (operators.length === 1) {
    const operator = operators[0]!;
    const allowed = EXPR_OPERATORS[operator]!;
    const stray = keys.filter((key) => key.startsWith("$") && key !== operator && !allowed.includes(key));
    if (stray.length > 0) {
      throw new Error(`表达式算子 ${operator} 不支持修饰键：${stray.join("、")}（允许：${allowed.join("、") || "无"}）`);
    }
  }

  if ("$state" in expr) {
    const resolved = ctx.get(String(expr.$state));
    return resolved === undefined && "$default" in expr ? expr.$default : resolved;
  }
  if ("$event" in expr) {
    const key = String(expr.$event);
    if (!ctx.event) return undefined;
    if (key === "" || key === ".") return ctx.event;
    return ctx.event[key];
  }
  if ("$form" in expr) {
    // 表单外的渲染期求值拿不到表单当前值：保留表达式对象，交给表单内按当前值解析
    if (!ctx.form) return { ...expr };
    const key = String(expr.$form);
    if (key === "" || key === ".") return ctx.form;
    return readPath(ctx.form, key.startsWith("/") ? key : `/${key}`);
  }
  if ("$row" in expr) {
    return ctx.row;
  }
  if ("$t" in expr) {
    const key = String(expr.$t);
    return ctx.labels?.[key] ?? (typeof expr.default === "string" ? expr.default : key);
  }
  if ("$template" in expr) {
    return interpolate(String(expr.$template), ctx);
  }
  if ("$expr" in expr) {
    const source = expr.$expr;
    if (typeof source !== "string" || source.trim() === "") {
      throw new Error("$expr 必须是非空的 MBEL 表达式字符串");
    }
    // env 必填且显式（business-logic.md §3.2.0 约定 1）：不给 env 就等于把整棵状态树
    // 塞进求值环境，dump_ast 采到的引用无法与真实依赖对应，静态分析形同虚设。
    if (!isPlainObject(expr.env)) {
      throw new Error(
        "$expr 必须携带显式 env 对象（如 { \"env\": { \"row\": { \"$state\": \"/row\" } } }）" +
          "——管道先跑、计算后跑，禁止把整棵状态树隐式塞进求值环境",
      );
    }
    const env: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(expr.env)) env[key] = resolveValue(item, ctx);
    return evalMbelSync(source, env, ctx.functions);
  }
  if ("$cond" in expr) {
    const condition = resolveValue(expr.$cond, ctx);
    return truthy(condition) ? resolveValue(expr.$then, ctx) : resolveValue(expr.$else, ctx);
  }
  if ("$computed" in expr) {
    const name = String(expr.$computed);
    const fn = computedRegistry.get(name);
    if (!fn) {
      console.warn(`[modu/spec] 未注册的 computed：${name}`);
      return undefined;
    }
    const rawArgs = isPlainObject(expr.args) ? expr.args : {};
    const args: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(rawArgs)) args[key] = resolveValue(item, ctx);
    return fn(args, ctx);
  }

  // 理论不可达：算子校验在函数入口已完成。防御性报错而非静默返回——
  // 静默返回非空对象会让 truthy() 恒真（business-logic.md §3.2.0 记录的事故模板）
  throw new Error(`未知的表达式算子：${Object.keys(expr).filter((key) => key.startsWith("$")).join("、")}`);
}

export function resolveProps(
  props: Record<string, unknown> | undefined,
  ctx: EvalContext,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props ?? {})) out[key] = resolveValue(value, ctx);
  return out;
}

export function truthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return Boolean(value);
}

/** 修饰键：依附于主算子（$state/$cond），单独出现或配错主算子都算错（args/env 是普通键，不在此列） */
const EXPR_MODIFIER_KEYS = new Set(["$default", "$then", "$else"]);

/**
 * 静态检查表达式键（校验期与渲染前共用同一规则；business-logic.md §1.4 断言 1）。
 * 返回错误消息列表（空 = 通过）：未知算子 / 多算子 / 修饰键无主 / $expr 缺 env。
 */
export function exprKeyErrors(value: unknown, at: string, out: string[] = [], depth = 0): string[] {
  if (depth > 12 || value === null || typeof value !== "object") return out;
  if (Array.isArray(value)) {
    for (const item of value) exprKeyErrors(item, at, out, depth + 1);
    return out;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  const operators = keys.filter((key) => key in EXPR_OPERATORS);
  const modifiers = keys.filter((key) => key.startsWith("$") && EXPR_MODIFIER_KEYS.has(key));
  const unknownKeys = keys.filter((key) => key.startsWith("$") && !(key in EXPR_OPERATORS) && !EXPR_MODIFIER_KEYS.has(key));
  if (unknownKeys.length > 0) {
    out.push(
      `${at}: 未知的表达式算子 ${unknownKeys.join("、")}（支持：${Object.keys(EXPR_OPERATORS).join("、")}）` +
        `——算子拼错曾会静默恒真，现在校验期即失败`,
    );
  } else if (operators.length > 1) {
    out.push(`${at}: 一个值表达式只能有一个算子，实际 ${operators.join("、")}`);
  } else if (operators.length === 0 && modifiers.length > 0) {
    out.push(`${at}: 表达式只有修饰键（${modifiers.join("、")}），缺少主算子（${Object.keys(EXPR_OPERATORS).join("、")}）`);
  }
  // 断言 2（§1.4）：$expr 的 env 必填且显式——缺失/非对象在校验期报错，不允许隐式塞整棵状态树
  if (operators.length === 1 && operators[0] === "$expr") {
    const env = (obj as Record<string, unknown>).env;
    if (env === null || typeof env !== "object" || Array.isArray(env)) {
      out.push(`${at}: $expr 必须携带显式 env 对象（business-logic.md §3.2.0）`);
    }
  }
  for (const item of Object.values(obj)) exprKeyErrors(item, at, out, depth + 1);
  return out;
}

/** 校验用：收集表达式里引用的路径与 computed 名（静态可分析性） */
export function collectExprRefs(value: unknown, refs: { paths: Set<string>; computed: Set<string> }): void {
  if (Array.isArray(value)) {
    for (const item of value) collectExprRefs(item, refs);
    return;
  }
  if (!isPlainObject(value)) return;
  if ("$state" in value) refs.paths.add(String(value.$state));
  if ("$computed" in value) refs.computed.add(String(value.$computed));
  for (const item of Object.values(value)) collectExprRefs(item, refs);
}

// ---------------------------------------------------------------- 内置纯函数

/**
 * 当前时刻（本地 ISO，秒精度）。
 *
 * 为什么需要它：审计要在**写入的那一刻**记时间。用 `$template` 拼不出来，
 * 用固定常量又没意义。返回本地时间而不是 UTC——审计是给人看的，
 * 与页面上其他时间列（数据日、算于）保持同一时区口径。
 */
registerComputed("now", () => {
  const d = new Date();
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
});

/**
 * 求和：`pluckJoin` 只能拼接，做合计会得到 "10522.22763.6" 这种字符串。
 * 空值/非数字一律跳过（UNKNOWN 不当 0），全部为空时返回 0。
 */
registerComputed("sum", (args) => {
  const rows = args.rows;
  const field = args.field === undefined ? undefined : String(args.field);
  const list = Array.isArray(rows) ? rows : [];
  let total = 0;
  for (const item of list) {
    const raw = field ? (isPlainObject(item) ? item[field] : undefined) : item;
    const n = typeof raw === "number" ? raw : Number(raw);
    if (raw !== null && raw !== undefined && raw !== "" && Number.isFinite(n)) total += n;
  }
  return total;
});

registerComputed("count", (args) => {
  const value = args.value;
  return Array.isArray(value) ? value.length : 0;
});

registerComputed("upper", (args) => String(args.value ?? "").toUpperCase());

registerComputed("join", (args) => {
  const value = args.value;
  const separator = typeof args.separator === "string" ? args.separator : "、";
  return Array.isArray(value) ? value.map((item) => String(item)).join(separator) : "";
});

registerComputed("formatDate", (args) => {
  const value = args.value;
  if (value === null || value === undefined || value === "") return "—";
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) return String(value);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
});

registerComputed("pluck", (args) => {
  const rows = args.rows;
  const field = String(args.field ?? "id");
  if (!Array.isArray(rows)) return [];
  return rows.map((row) => (isPlainObject(row) ? row[field] : undefined));
});

registerComputed("add", (args) => {
  const a = Number(args.a ?? 0);
  const b = Number(args.b ?? 0);
  return (Number.isFinite(a) ? a : 0) + (Number.isFinite(b) ? b : 0);
});

/** 按字段等于某值计数（统计卡片用） */
registerComputed("countWhere", (args) => {
  const rows = args.rows;
  const field = String(args.field ?? "");
  const expected = args.value;
  if (!Array.isArray(rows)) return 0;
  /**
   * 少了 value 就静默返回 0 是最坏的一种「对」：统计卡上显示 0 条，人以为是没数据，
   * 实际是参数名写错了（写成 eq / target 之类）。这里给一声可定位的报错再说 0，
   * 不抛异常——一个统计卡的配置错误不该把整页打成白屏。
   */
  if (expected === undefined) {
    console.error(
      `[modu/spec] countWhere 缺 value 参数（收到：${Object.keys(args).join("、") || "空"}）。` +
        `正确写法：{ "$computed": "countWhere", "args": { "rows": ..., "field": "period", "value": "day" } }`,
    );
    return 0;
  }
  return rows.filter((row) => isPlainObject(row) && String(row[field]) === String(expected)).length;
});

/**
 * 把「一行一条、字段用分隔符拼起来」的字符串数组摊成对象数组，供 DataTable 直出表格。
 *
 * 为什么需要它：这类台账在库里常常是一个 json 数组，每条是
 * 「点位 | 项目 | 频次 | 方式 | 方法 | 限值」这样的一整行文本。表格物料只吃对象数组，
 * 页面又不能在 spec 里写代码（铁律 4），所以在表达式层给一个纯函数：
 * 拆列规则由 keys 声明、分隔符由 sep 声明，全是可校验的配置。
 *
 * 缺列的行补空串（不丢行），多出来的段并进最后一列（不丢信息）。
 */
registerComputed("splitColumns", (args) => {
  const rows = args.rows;
  const sep = String(args.sep ?? "|");
  const keys = Array.isArray(args.keys) ? args.keys.map((key) => String(key)) : [];
  if (!Array.isArray(rows) || keys.length === 0) return [];
  return rows.map((row) => {
    const parts = String(row ?? "")
      .split(sep)
      .map((part) => part.trim());
    const out: Record<string, string> = {};
    keys.forEach((key, index) => {
      if (index === keys.length - 1 && parts.length > keys.length) {
        out[key] = parts.slice(index).join(` ${sep} `);
        return;
      }
      out[key] = parts[index] ?? "";
    });
    return out;
  });
});

/**
 * 号码模板预览：`SP-YYYYMMDD-###` → `SP-20261112-001`。
 *
 * 为什么走平台而不是让实施手填「示例」：手填的示例迟早和模板不一致，而
 * 「示例和实际发出来的号不一样」会让人第一时间怀疑编号规则本身。这里与命令执行
 * 共用 `logic/numbering.ts` 的同一个解析/渲染函数，页面看到的示例就是发号时的结果。
 *
 * 模板非法返回空串（不是抛错）：编辑框边打边预览，中间态不该炸掉整页。
 */
registerComputed("numberSample", (args) => {
  const template = args.template ?? args.value;
  const atRaw = args.at;
  const at = typeof atRaw === "string" && atRaw !== "" ? new Date(atRaw) : undefined;
  return sampleNumber(template, at !== undefined && !Number.isNaN(at.getTime()) ? at : undefined) ?? "";
});

/**
 * 结构化录入 → 号码模板。规则表达式的「编译」只此一处，页面预览与命令落库共用。
 *
 * 录入界面不让人手写 `SP-YYYYMMDD-###`：前缀、时间粒度、序号位数分开填，这里拼成模板。
 * 手写的坏处是模板和字段各说各话（表头写「按日」、模板里却没有 DD），拼出来的只有一份真相。
 *
 * 参数：
 *   prefix    业务号前缀（必填；已 trim，不合法时返回空串让预览和校验都看得见）
 *   timePart  时间粒度："" / YYYY / YYYYMM / YYYYMMDD / YYYYMMDDHH
 *   digits    序号位数（1-12，与 numbering.MAX_DIGITS 对齐）
 *
 * 返回：模板字符串（如 `ZL-YYYYMMDD-###`），参数不合法返回空串。
 */
registerComputed("seqFormat", (args) => {
  const prefix = String(args.prefix ?? "").trim();
  if (!prefix) return "";
  const timePart = String(args.timePart ?? "").trim();
  const allowedTime = new Set(["", "YYYY", "YYYYMM", "YYYYMMDD", "YYYYMMDDHH"]);
  if (!allowedTime.has(timePart)) return "";
  const rawDigits = Number(args.digits);
  if (!Number.isFinite(rawDigits) || rawDigits < 1 || rawDigits > 12) return "";
  const digits = Math.trunc(rawDigits);
  const parts = [prefix];
  if (timePart) parts.push(timePart);
  parts.push("#".repeat(digits));
  return parts.join("-");
});

/**
 * 数「这个字段真的有值」的行数（非 null / 非 undefined / 非空串）。
 *
 * 和 `countWhere` 的区别：那个只能比对固定值，数不了「有值」。
 * 页面上要说清「78 行里只有 21 行有温度」，靠的就是这个。
 */
registerComputed("countFilled", (args) => {
  const rows = args.rows;
  const field = String(args.field ?? "");
  if (!Array.isArray(rows)) return 0;
  return rows.filter((row) => {
    if (!isPlainObject(row)) return false;
    const v = row[field];
    if (v === null || v === undefined || v === "") return false;
    return !(Array.isArray(v) && v.length === 0);
  }).length;
});

/** 取某字段并拼接（层级路径用） */
registerComputed("pluckJoin", (args) => {
  const rows = args.rows;
  const field = String(args.field ?? "");
  const separator = typeof args.separator === "string" ? args.separator : " / ";
  if (!Array.isArray(rows)) return "";
  return rows
    .map((row) => (isPlainObject(row) ? String(row[field] ?? "") : ""))
    .filter(Boolean)
    .join(separator);
});

/**
 * 按条件过滤行（列表页的客户端过滤；服务端 filter 只支持 eq，做不了区间）。
 *
 * 参数：
 *   rows    数组（通常 { $state: "/rows" }）
 *   field   字段名
 *   eq      精确匹配（字符串比较，忽略类型差异）
 *   from/to 范围（用于日期字符串；ISO 格式可直接字典序比较）
 *
 * 语义：
 *   - 三个条件都为空 → 返回原数组（不过滤）
 *   - 同时给多个条件 → AND
 *   - 空字符串视为「未设置」，跳过该条件（与 filter 未就绪跳过整查的口径一致）
 */
registerComputed("filterRows", (args) => {
  const rows = args.rows;
  if (!Array.isArray(rows)) return [];
  const field = String(args.field ?? "");
  const eq = args.eq;
  const from = args.from;
  const to = args.to;
  const hasEq = eq !== undefined && eq !== null && eq !== "";
  const hasFrom = from !== undefined && from !== null && from !== "";
  const hasTo = to !== undefined && to !== null && to !== "";
  if (!field || (!hasEq && !hasFrom && !hasTo)) return rows;

  return rows.filter((row) => {
    if (!isPlainObject(row)) return false;
    const raw = row[field];
    if (hasEq && String(raw) !== String(eq)) return false;
    if (hasFrom || hasTo) {
      // 日期/时间统一成可比较的字符串：ISO 与 "YYYY-MM-DD" 都可按字典序比
      const value = raw instanceof Date ? raw.toISOString() : String(raw ?? "");
      if (!value) return false;
      if (hasFrom && value < String(from)) return false;
      if (hasTo && value > String(to)) return false;
    }
    return true;
  });
});

/**
 * 把 "YYYY-MM-DD" 变成当日末尾（"YYYY-MM-DDT23:59:59.999Z"）。
 *
 * 为什么需要：日期区间过滤时，`to = 2026-03-05` 若直接做字符串比较，
 * `2026-03-05T08:30:00Z` > `2026-03-05`，当天数据会被漏掉。
 * 区间上界必须取当日最后一刻。
 */
registerComputed("formatDate", (args) => {
  const from = args.value ?? args.from;
  return formatDateValue({
    from,
    ...(typeof args.pattern === "string" ? { pattern: args.pattern } : {}),
    ...(typeof args.tz === "string" ? { tz: args.tz } : {}),
  });
});

registerComputed("rollup", (args) => {
  const rows = Array.isArray(args.rows) ? args.rows : [];
  const by = typeof args.by === "string" ? args.by : "";
  const field = typeof args.field === "string" ? args.field : "";
  const agg = typeof args.agg === "string" ? args.agg : "sum";
  const as = typeof args.as === "string" && args.as.trim() !== "" ? args.as : `${field || "rollup"}_${agg}`;
  const groups = new Map<string, unknown[]>();
  for (const row of rows) {
    const record = row !== null && typeof row === "object" ? (row as Record<string, unknown>) : {};
    const key = by === "" ? "" : String(record[by] ?? "");
    const list = groups.get(key) ?? [];
    list.push(record);
    groups.set(key, list);
  }
  const values = new Map<string, number>();
  for (const [key, list] of groups) {
    const numbers = field === ""
      ? []
      : list.map((row) => Number((row as Record<string, unknown>)[field])).filter((value) => Number.isFinite(value));
    let value: number;
    if (agg === "count") value = list.length;
    else if (agg === "avg") value = numbers.length > 0 ? numbers.reduce((a, b) => a + b, 0) / numbers.length : 0;
    else if (agg === "min") value = numbers.length > 0 ? Math.min(...numbers) : 0;
    else if (agg === "max") value = numbers.length > 0 ? Math.max(...numbers) : 0;
    else value = numbers.reduce((a, b) => a + b, 0);
    values.set(key, value);
  }
  return rows.map((row) => {
    const record = row !== null && typeof row === "object" ? (row as Record<string, unknown>) : {};
    const key = by === "" ? "" : String(record[by] ?? "");
    return { ...record, [as]: values.get(key) ?? 0 };
  });
});

registerComputed("dateAdd", (args) => {
  const from = args.value ?? args.from;
  return dateAddValue({
    from,
    ...(typeof args.days === "number" ? { days: args.days } : {}),
    ...(typeof args.months === "number" ? { months: args.months } : {}),
    ...(typeof args.pattern === "string" ? { pattern: args.pattern } : {}),
    ...(typeof args.tz === "string" ? { tz: args.tz } : {}),
  });
});

registerComputed("dateDiff", (args) => {
  const from = args.from ?? args.value;
  const to = args.to ?? args.until;
  return dateDiffValue({
    from,
    to,
    ...(typeof args.tz === "string" ? { tz: args.tz } : {}),
  });
});

registerComputed("dayEnd", (args) => {
  const raw = args.value;
  if (raw === undefined || raw === null || raw === "") return "";
  const text = String(raw);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return text; // 已是时间戳/非日期则原样返回
  return `${text}T23:59:59.999Z`;
});

registerComputed("pick", (args) => {
  const row = args.row;
  const field = String(args.field ?? "");
  return isPlainObject(row) ? row[field] : undefined;
});

/**
 * 附件地址（`args.id` → 可直接打开的 URL）。
 *
 * 为什么要在内核里拼：业务页面需要「点一下就能看扫描件」，但**端口是环境事实**，
 * 不能写进页面配置（换端口、换部署形态就废）。hub 已把后端地址注入到页面
 * （`window.__MODU_SERVER_URL__`，多应用时还有 `__MODU_APP_ID__`），这里把它和
 * 附件路径拼起来，页面配置只表达「看这个附件」，不表达「服务在哪」。
 *
 * 单应用走 `/api/attachments/:id`，多应用走 `/api/app/:appId/attachments/:id`
 * ——两个端点服务端都注册了，选择取决于 hub 有没有注入 appId。
 *
 * 取不到注入地址时返回相对路径（页面本身由 serve 提供时仍然可用），空 id 返回空串
 * （页面据此判断「没有扫描件」，不渲染查看入口）。
 */
registerComputed("attachmentUrl", (args) => {
  const id = args.id === undefined || args.id === null ? "" : String(args.id).trim();
  if (!id) return "";
  const scope = globalThis as { __MODU_SERVER_URL__?: unknown; __MODU_APP_ID__?: unknown };
  const base = typeof scope.__MODU_SERVER_URL__ === "string" ? scope.__MODU_SERVER_URL__.replace(/\/+$/, "") : "";
  const appId = typeof scope.__MODU_APP_ID__ === "string" ? scope.__MODU_APP_ID__ : "";
  const path = appId
    ? `/api/app/${encodeURIComponent(appId)}/attachments/${encodeURIComponent(id)}`
    : `/api/attachments/${encodeURIComponent(id)}`;
  return `${base}${path}`;
});

/**
 * 声明式派生 selector（v2.12）：`{ "$computed": "select", "args": { rows, where, sort, groupBy, fields, limit } }`。
 * 纯客户端、无请求；依赖的 state 变化后由 runtime 重新求值（derived 状态也走这里）。
 * where 支持 `{ field, op, value }[]`（eq/neq/in/contains/startsWith/gt/gte/lt/lte/isNull）或 `{ field: value }` 等值映射。
 */
function compareSelector(a: unknown, b: unknown): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a ?? "").localeCompare(String(b ?? ""), "zh-CN");
}

function matchesSelector(row: Record<string, unknown>, condition: { field: string; op?: string; value?: unknown }): boolean {
  const actual = row[condition.field];
  switch (condition.op ?? "eq") {
    case "neq": return actual !== condition.value;
    case "in": return Array.isArray(condition.value) && condition.value.some((item) => item === actual);
    case "contains": return String(actual ?? "").includes(String(condition.value ?? ""));
    case "startsWith": return String(actual ?? "").startsWith(String(condition.value ?? ""));
    case "gt": return compareSelector(actual, condition.value) > 0;
    case "gte": return compareSelector(actual, condition.value) >= 0;
    case "lt": return compareSelector(actual, condition.value) < 0;
    case "lte": return compareSelector(actual, condition.value) <= 0;
    case "isNull": return actual === null || actual === undefined || actual === "";
    default: return actual === condition.value;
  }
}

registerComputed("select", (args) => {
  const source = Array.isArray(args.rows) ? (args.rows as Array<Record<string, unknown>>) : [];
  let rows = [...source];
  if (Array.isArray(args.where)) {
    const conditions = args.where as Array<{ field: string; op?: string; value?: unknown }>;
    rows = rows.filter((row) => conditions.every((condition) => condition && typeof condition.field === "string" && matchesSelector(row, condition)));
  } else if (isPlainObject(args.where)) {
    const entries = Object.entries(args.where);
    rows = rows.filter((row) => entries.every(([field, value]) => row[field] === value));
  }
  if (Array.isArray(args.sort)) {
    const specs = args.sort as Array<{ field: string; order?: "asc" | "desc" }>;
    rows.sort((a, b) => {
      for (const spec of specs) {
        if (!spec || typeof spec.field !== "string") continue;
        const order = compareSelector(a[spec.field], b[spec.field]);
        if (order !== 0) return spec.order === "desc" ? -order : order;
      }
      return 0;
    });
  }
  if (Array.isArray(args.fields)) {
    const fields = (args.fields as unknown[]).map(String);
    rows = rows.map((row) => Object.fromEntries(fields.map((field) => [field, row[field]])));
  }
  if (typeof args.limit === "number" && args.limit >= 0) rows = rows.slice(0, args.limit);
  if (typeof args.groupBy === "string" && args.groupBy !== "") {
    const groups: Record<string, Array<Record<string, unknown>>> = {};
    for (const row of rows) {
      const key = String(row[args.groupBy] ?? "");
      (groups[key] ??= []).push(row);
    }
    return groups;
  }
  return rows;
});
