/**
 * 定义期 lint：schema 感知的数值风险检查（mbel-numeric-review-feedback.md §1 ①②③ / §3.1）。
 *
 * 为什么必须有这一层：MBEL 的 checker 对**数据**结构性失明（`EMember` 恒 `UnknownN`、
 * `CheckCtx` 无列型通道），所以「decimal 列被当 double 累加」「bigint id 进 `==`」这类
 * 错误语言侧永远查不出来——宿主侧 lint 是唯一执法点，而且是**永久件**（没有「等语言修」）。
 *
 * 三组检查（都是 warning，§5-1 拍板：先观察噪声，稳定后再分级收严）：
 *   1. 除法/幂没有零守卫 —— `1/0 = +Inf`，`Inf > 0.5` 判真，判案规则会静默判错（过渡件：
 *      mbel 0.4 把除零转 error 之后本条降级或退役）；
 *   2. 浮点列参与 `==` / `!=` —— 天然近似，相等判定没有业务含义（永久件）；
 *   3. 列值域/标度风险 —— `int8/bigint`（>2^53 后 `==` 可能误判相等）、`numeric(p,s)` 且
 *      `s > 0` 或 `p−s ≥ 16`（小数混进「最小整数单位」纪律 / 值域可越 2^53）（永久件）。
 *
 * 边界（刻意）：**只读本地列型快照，零网络**（§5-2 拍板）。列型未知时不报，而不是报
 * 「列没问题」——lint 的价值在于不误报，宁缺勿滥。
 */
import { astTree, type DumpNode } from "../mbel/refs.ts";
import type { LogicBundle } from "./types.ts";

export type LintCode =
  | "LINT_DIV_UNGUARDED"
  | "LINT_FLOAT_EQUALITY"
  | "LINT_BIGINT_IN_EXPRESSION"
  | "LINT_DECIMAL_IN_EXPRESSION"
  | "LINT_DECIMAL_ORDERING";

export interface LintFinding {
  code: LintCode;
  /** warning = 作者注意；error = 运行期必炸/必错（进 check 的 errors，非零退出） */
  severity: "warning" | "error";
  /** 定位：`rules.claim.rules[0].when` / `commands.pay.steps[2].expr` 这类取值路径 */
  at: string;
  message: string;
  hint?: string;
}

export interface LintOptions {
  /**
   * 列型快照：`schema.table.column` → PG 类型串（`numeric(12,2)` / `int8` / `double precision` …）。
   * 来自 introspection 的本地快照；不传 = 跳过全部列型检查（除法守卫仍会跑）。
   */
  columnTypes?: Record<string, string>;
  /**
   * 实体表名（如 `modu_app.expense`）：`entity.<列>` 引用按它查列型。
   * 不传时退化为「按列名在全快照里唯一匹配」，重名列一律当未知（不猜）。
   */
  entityTable?: string;
}

/** 双精度整数精确上界（2^53−1）；超过它的整数在表达式里不再逐位精确 */
export const MAX_SAFE_INTEGER_52 = 9_007_199_254_740_991;

/** 表达式取值路径上认的键：逻辑 DSL 里所有 MBEL 源码都落在这三个键上 */
const EXPRESSION_KEYS = new Set(["when", "expr", "guard"]);

export function lintLogic(bundle: LogicBundle, options: LintOptions = {}): LintFinding[] {
  const findings: LintFinding[] = [];
  for (const { at, source } of expressionsOf(bundle)) {
    let root: DumpNode;
    try {
      root = astTree(source);
    } catch {
      // 语法错误由 validateLogic 的 checkMbel 报（同一条表达式不重复报两遍）
      continue;
    }
    const guarded = guardedPaths(root);

    // ---- ① 非守卫除法 / 幂 ----
    eachNode(root, (node) => {
      const op = binOp(node);
      if (op !== "/" && op !== "**") return;
      const denominator = node.children[2];
      if (!denominator) return;
      const refs = pathsIn(denominator);
      if (refs.length === 0) return; // 常量分母：语料钉住 `1/0 → +Inf`，不在这里报
      const unguarded = refs.filter((path) => !guarded.has(path));
      if (unguarded.length === 0) return;
      findings.push({
        code: "LINT_DIV_UNGUARDED",
        severity: "warning",
        at,
        message: `${op} 的分母 ${unguarded.join("、")} 没有零守卫：当前内核里 1/0 = +Inf，而 Inf > 0.5 判真`,
        hint: `在同一个 when 里加 ${unguarded[0]} != 0（或把除法下推到 SQL：SQL 除零会报错，不会静默给 Inf）`,
      });
    });

    // ---- ② 浮点列参与相等判定 ----
    const equalityPaths: string[] = [];
    eachNode(root, (node) => {
      const op = binOp(node);
      if (op !== "==" && op !== "!=") return;
      for (const side of node.children.slice(1)) {
        for (const path of pathsIn(side)) {
          if (numericKind(columnTypeOf(path, options)) === "float") equalityPaths.push(path);
        }
      }
    });
    if (equalityPaths.length > 0) {
      findings.push({
        code: "LINT_FLOAT_EQUALITY",
        severity: "warning",
        at,
        message: `浮点列 ${[...new Set(equalityPaths)].join("、")} 参与 ==/!= 判定：float 是近似值，相等判定没有业务含义`,
        hint: "改成区间比较（如 abs(a - b) < 0.0001），或把该列改成 numeric(p,s) 并把比较下推 SQL",
      });
    }

    // ---- ③ 列值域 / 标度风险 ----
    const bigints: string[] = [];
    const decimals: string[] = [];
    for (const path of pathsIn(root)) {
      const kind = numericKind(columnTypeOf(path, options));
      if (kind === "bigint") bigints.push(path);
      if (kind === "decimal") decimals.push(path);
    }
    if (bigints.length > 0) {
      findings.push({
        code: "LINT_BIGINT_IN_EXPRESSION",
        severity: "warning",
        at,
        message: `bigint 列 ${[...new Set(bigints)].join("、")} 进了表达式：超过 2^53−1（${MAX_SAFE_INTEGER_52}）后 == 可能把两个不同的值判成相等`,
        hint: "id / 大计数不要进表达式；按 id 定位走 persist 的 where 或 SQL 条件",
      });
    }
    if (decimals.length > 0) {
      findings.push({
        code: "LINT_DECIMAL_IN_EXPRESSION",
        severity: "warning",
        at,
        message: `numeric 小数列 ${[...new Set(decimals)].join("、")} 进了表达式：JSON 边界会把小数灌成 double，金额纪律要求「最小整数单位」（分）参与运算`,
        hint: "金额列存整数分（或把合计下推 SQL），表达式里只用整数；确需小数请限定在 s=0 的列上",
      });
    }

    // ---- ④ decimal 列直接参与排序比较（approval G13，error 级）----
    // decimal 列读回是字符串、入参是数字：MBEL 混类型比较直接 EXPR_TYPE_ERROR，字符串比较是
    // 字典序（"850.00" > 900 为假）。DSL 内存库与真库的类型路径因此不同构——直接比较会在
    // 「测试绿、生产炸」。排序比较必须 float()/int() 显式换边（两侧类型才同构）。
    const rawDecimalOrdering: string[] = [];
    eachNode(root, (node) => {
      const op = binOp(node);
      if (op !== ">" && op !== "<" && op !== ">=" && op !== "<=") return;
      for (const side of node.children.slice(1)) {
        if (isNumericCoercionCall(side)) continue;
        for (const path of pathsIn(side)) {
          if (numericKind(columnTypeOf(path, options)) === "decimal") rawDecimalOrdering.push(path);
        }
      }
    });
    if (rawDecimalOrdering.length > 0) {
      findings.push({
        code: "LINT_DECIMAL_ORDERING",
        severity: "error",
        at,
        message: `decimal 列 ${[...new Set(rawDecimalOrdering)].join("、")} 直接参与排序比较：列值读回是字符串、入参是数字，混类型比较运行时报错、字符串比较是字典序`,
        hint: "用 float() 显式换边并带 nil 守卫（如 `entity.amount != nil && input.x > float(entity.amount)`）；零点比较同理（float(x) <= 0）",
      });
    }
  }
  return dedupe(findings);
}

/** 子树是不是 float()/int() 显式换边调用（call 的首个子节点是函数名 id 节点，名字在 value 里） */
function isNumericCoercionCall(node: DumpNode): boolean {
  if (node.name !== "call" || node.children.length < 2) return false;
  const fn = node.children[0];
  return fn?.name === "id" && (fn.value === "float" || fn.value === "int");
}

// ---------------------------------------------------------------- 表达式采集

function expressionsOf(bundle: LogicBundle): Array<{ at: string; source: string }> {
  const out: Array<{ at: string; source: string }> = [];
  walkValue(bundle as unknown, "", out);
  return out;
}

function walkValue(value: unknown, at: string, out: Array<{ at: string; source: string }>): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => walkValue(item, `${at}[${index}]`, out));
    return;
  }
  if (value === null || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const next = at === "" ? key : `${at}.${key}`;
    if (EXPRESSION_KEYS.has(key) && typeof child === "string") {
      out.push({ at: next, source: child });
      continue;
    }
    walkValue(child, next, out);
  }
}

// ---------------------------------------------------------------- AST 小工具

/** `bin(<op>, a, b)` → op；不是二元运算返回 null（dump 里算符是第一个子节点） */
function binOp(node: DumpNode): string | null {
  if (node.name !== "bin" || node.children.length < 3) return null;
  const op = node.children[0];
  if (!op || op.children.length > 0) return null;
  return op.name;
}

function eachNode(node: DumpNode, visit: (node: DumpNode) => void): void {
  visit(node);
  for (const child of node.children) eachNode(child, visit);
}

/** 子树里的完整引用路径（`entity.amount`）；`call` 的首个子节点是函数名，跳过 */
function pathsIn(node: DumpNode): string[] {
  const out = new Set<string>();
  const walk = (current: DumpNode, skipFirst: boolean): void => {
    if (current.name === "call") {
      current.children.forEach((child, index) => walk(child, index === 0));
      return;
    }
    if (current.children.length === 0) {
      if (current.name === "id" && !skipFirst && current.value) out.add(current.value);
      return;
    }
    for (const child of current.children) walk(child, false);
  };
  walk(node, false);
  return [...out];
}

/** 整棵 AST 里被「≠0 / >0 / 0<」守住的引用（同子句内比较即可，不做控制流分析） */
function guardedPaths(root: DumpNode): Set<string> {
  const guarded = new Set<string>();
  eachNode(root, (node) => {
    const op = binOp(node);
    if (op !== "!=" && op !== ">" && op !== "<") return;
    const left = node.children[1];
    const right = node.children[2];
    if (!left || !right) return;
    if (isLiteralZero(right)) for (const path of pathsIn(left)) guarded.add(path);
    else if (op === "<" && isLiteralZero(left)) for (const path of pathsIn(right)) guarded.add(path);
  });
  return guarded;
}

function isLiteralZero(node: DumpNode): boolean {
  if (node.children.length > 0) return false;
  if (node.name !== "int" && node.name !== "float") return false;
  return node.value !== undefined && Number(node.value) === 0;
}

// ---------------------------------------------------------------- 列型分类

/**
 * `entity.<列>` → 列型串。其它根（`input` / `params` / `derived` / `actor`…）不是表列，
 * 一律当未知——把参数包里的字段当列型检查只会制造假警。
 */
function columnTypeOf(path: string, options: LintOptions): string | undefined {
  const table = options.columnTypes;
  if (!table) return undefined;
  const [root, ...rest] = path.split(".");
  if (root !== "entity" && root !== "row") return undefined;
  const column = rest.length > 0 ? rest[rest.length - 1]! : root;
  if (options.entityTable) {
    const qualified = table[`${options.entityTable}.${column}`];
    if (qualified) return qualified;
  }
  const matches = Object.entries(table).filter(([key]) => key.endsWith(`.${column}`));
  return matches.length === 1 ? matches[0]![1] : undefined;
}

/** PG 列型 → 风险类别；未知/安全类型返回 undefined（不报 = 不误报） */
function numericKind(type: string | undefined): "bigint" | "decimal" | "float" | undefined {
  if (!type) return undefined;
  const text = type.toLowerCase().trim();
  if (text === "int8" || text === "bigint") return "bigint";
  if (text === "float4" || text === "float8" || text === "real" || text === "double precision") return "float";
  const sized = /^(?:numeric|decimal)\s*\(\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(text);
  if (sized) {
    const precision = Number(sized[1]);
    const scale = Number(sized[2]);
    // s = 0 且 p ≤ 16：整数且值域在 2^53 内，加法与比较仍逐位精确
    return scale > 0 || precision - scale >= 16 ? "decimal" : undefined;
  }
  if (text === "numeric" || text === "decimal") return "decimal"; // 未标精度 = 可存小数
  return undefined;
}

function dedupe(findings: LintFinding[]): LintFinding[] {
  const seen = new Set<string>();
  const out: LintFinding[] = [];
  for (const finding of findings) {
    const key = `${finding.code}@${finding.at}@${finding.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(finding);
  }
  return out;
}
