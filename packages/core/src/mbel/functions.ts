/**
 * 表达式函数（`.modu/logic/functions.json`，MBEL functions file v1）。
 *
 * 上游能力：`eval_with_functions(code, env, funcs_json, mode, engine)` 每次调用都
 * 重新解析并注册整份函数集（mbel P1 编译句柄尚未落地）。modu 侧做两件事补偿：
 *
 *  1. **按表达式取可达子集**：一条规则只注册它真正（传递）调用的函数，
 *     而不是整份 32 个。注册成本从 ~125µs/次降到与子集大小成正比。
 *  2. **调用判定缓存**：表达式文本 → 是否调用 UDF 只算一次；不调用就走无函数的
 *     快路径 `eval_expr`（避免为「纯聚合/比较」规则付注册费）。
 *
 * 本模块零宿主依赖（不读文件）：装载由 server/CLI 负责，浏览器只接收已解析的 JSON。
 */
import { codeFromMessage } from "./errorCodes.ts";
import { getKernelSync } from "./kernel.ts";

/** functions file 里的单条定义（v1） */
export interface MbelFunctionDef {
  name: string;
  /** 省略 = 从 body 的自由标识符按首次出现顺序自动抽取 */
  params?: string[];
  body: string;
  description?: string;
}

/** 已校验、可直接交给 wasm 的函数集 */
export interface MbelFunctions {
  readonly version: 1;
  readonly defs: readonly MbelFunctionDef[];
  /** canonical JSON（只含 mbel 认识的字段；每调一次 eval_with_functions 都传它） */
  readonly json: string;
  readonly names: ReadonlySet<string>;
  readonly arities: ReadonlyMap<string, number>;
  /** 注册名后跟 `(` 的探测器（无 g 标志，可安全重复 test） */
  readonly callPattern: RegExp;
  /** 每个函数的直接调用依赖（仅限本文件内的函数名） */
  readonly deps: ReadonlyMap<string, readonly string[]>;
}

export type FunctionsParseResult =
  | { ok: true; functions: MbelFunctions }
  | { ok: false; message: string; code: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(message: string, code = "FUNC_FILE"): FunctionsParseResult {
  return { ok: false, message, code };
}

/* ---------------------------------------------------------------- 保留名清单
 * 改造计划 P1.5：functions.json 的函数名不得占用 MBEL 语言保留名。
 *
 * 为什么必须有这层：不拦的话项目函数能**遮蔽** wasm 内置——实测（0.3.7）定义
 * `upper → 42` 后 `upper('ab')` 返回 42；而 `len` 走 standard 方言的特判路径遮不掉，
 * 同一语言两种行为。调用点解析发生在 wasm 侧，TS 侧唯一可靠的拦截点是注册前。
 *
 * 清单来源与同步纪律：对 vendor wasm **实证枚举**——抽 wasm 字符串常量作候选全集，
 * 逐个 eval `<name>()`，按结果分类：「is not defined」= 非保留；「unexpected keyword」
 * /parse error（if、let）= 关键字；「invalid call target」= 字面量（0.3.7 的空值字面量
 * 是 nil 不是 null）；聚合 = disassemble 出 CALLAGG 字节码。**换 vendor wasm 版本时
 * （kernel.ts 的 MBEL_VERSION / MBEL_WASM_SHA256 纪律）必须重新枚举并同步本清单**。
 * 之所以硬编码：0.3.7 只有 describe_abi（吐 wasm 导出表）与 describe_functions（只
 * 描述用户函数），没有 describe_builtins 导出——内置清单拿不到运行时权威来源。
 * `$env` 例外：引擎注册时其实已拒（"function name "$env" is reserved"），TS 侧先拒
 * 只是为了错误码可读（FUNC_NAME_RESERVED），不必等到引擎报 EXPR_*。
 */
const MBEL_RESERVED_CATEGORIES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["关键字", ["and", "contains", "else", "endsWith", "if", "in", "let", "matches", "not", "or", "startsWith"]],
  ["字面量", ["false", "nil", "true"]],
  ["环境访问符", ["$env"]],
  ["聚合内置函数", ["all", "any", "count", "max", "mean", "median", "min", "none", "one", "sum"]],
  [
    "内置函数",
    [
      "abs", "bitand", "bitnand", "bitnot", "bitor", "bitshl", "bitshr", "bitushr", "bitxor",
      "ceil", "concat", "date", "duration", "filter", "find", "findIndex", "findLast",
      "findLastIndex", "first", "flatten", "float", "floor", "fromBase64", "fromJSON",
      "fromPairs", "get", "groupBy", "hasPrefix", "hasSuffix", "indexOf", "int", "join",
      "keys", "last", "lastIndexOf", "len", "lower", "map", "now", "reduce", "repeat",
      "replace", "reverse", "round", "sort", "sortBy", "split", "splitAfter", "string",
      "take", "timezone", "toBase64", "toJSON", "toPairs", "trim", "trimPrefix",
      "trimSuffix", "type", "uniq", "upper", "values",
    ],
  ],
];

/** 保留名 → 类别（供错误信息与测试断言用） */
export const MBEL_RESERVED_NAMES: ReadonlyMap<string, string> = new Map(
  MBEL_RESERVED_CATEGORIES.flatMap(([category, names]) => names.map((name) => [name, category] as const)),
);

function canonicalJson(defs: readonly MbelFunctionDef[]): string {
  return JSON.stringify({
    version: 1,
    functions: defs.map((def) => ({
      name: def.name,
      ...(def.params ? { params: def.params } : {}),
      body: def.body,
      ...(def.description ? { description: def.description } : {}),
    })),
  });
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildCallPattern(names: Iterable<string>): RegExp {
  const sorted = [...names].sort((a, b) => b.length - a.length);
  // `(?<![\w$])`：函数名前面不能是标识符字符（避免 row.my_helper( 误判成本文件的 helper）
  return new RegExp(`(?<![\\w$])(?:${sorted.map(escapeRegExp).join("|")})\\s*\\(`);
}

function calledNames(source: string, names: ReadonlySet<string>): string[] {
  if (names.size === 0) return [];
  const pattern = new RegExp(
    `(?<![\\w$])(${[...names].sort((a, b) => b.length - a.length).map(escapeRegExp).join("|")})\\s*\\(`,
    "g",
  );
  const found = new Set<string>();
  for (const match of source.matchAll(pattern)) {
    if (match[1]) found.add(match[1]);
  }
  return [...found];
}

/**
 * 解析并校验 functions 文件。
 *
 * 接受裸数组或 `{version, functions}` 信封（与 modu 其他逻辑文件同一口径）。
 * 校验分两层：
 *   - 结构：名称/参数/body 类型、重名、版本；
 *   - 引擎：`describe_functions` 校验名称/参数与 body 可解析，随后用
 *     `eval_with_functions("1", …, "checked")` 让 P2 检查器逐个体检 body
 *     （类型、未知名、体内调用的 arity/未知函数）。
 *
 * 失败不抛异常——调用方（校验器/装载器）需要把错误收进报告而不是中断启动。
 */
export function parseFunctionsFile(raw: unknown): FunctionsParseResult {
  const envelope = Array.isArray(raw) ? { version: 1, functions: raw } : raw;
  if (!isRecord(envelope)) {
    return fail("functions 文件必须是对象（{version, functions}）或函数数组");
  }
  if (envelope.version !== undefined && envelope.version !== 1) {
    return fail(`functions 文件版本不支持：${String(envelope.version)}（只支持 1）`);
  }
  if (!Array.isArray(envelope.functions)) {
    return fail("functions 文件缺少 functions 数组");
  }

  const defs: MbelFunctionDef[] = [];
  const seen = new Set<string>();
  for (const [index, item] of envelope.functions.entries()) {
    const at = `functions[${index}]`;
    if (!isRecord(item)) return fail(`${at}: 必须是对象`);
    const name = item.name;
    const body = item.body;
    if (typeof name !== "string" || name.trim() === "") return fail(`${at}: name 必须是非空字符串`);
    if (typeof body !== "string") return fail(`${at}: body 必须是字符串（函数 ${name}）`);
    const reservedCategory = MBEL_RESERVED_NAMES.get(name);
    if (reservedCategory) {
      return fail(
        `${at}: 函数名 ${name} 是 MBEL ${reservedCategory}，保留名不可占用——` +
          `定义它会遮蔽内置语义（遮蔽成功的悄悄改行为，遮不掉的永远调不到）`,
        "FUNC_NAME_RESERVED",
      );
    }
    if (seen.has(name)) return fail(`${at}: 函数名重复：${name}`, "FUNC_DUPLICATE");
    seen.add(name);
    if (item.params !== undefined) {
      if (!Array.isArray(item.params) || item.params.some((param) => typeof param !== "string")) {
        return fail(`${at}: params 必须是字符串数组（函数 ${name}）`);
      }
    }
    if (item.description !== undefined && typeof item.description !== "string") {
      return fail(`${at}: description 必须是字符串（函数 ${name}）`);
    }
    defs.push({
      name,
      ...(item.params ? { params: item.params as string[] } : {}),
      body,
      ...(item.description ? { description: item.description as string } : {}),
    });
  }

  const json = canonicalJson(defs);
  const kernel = getKernelSync();

  const describedRaw = kernel.describeFunctions(json);
  const arities = new Map<string, number>();
  try {
    const described = JSON.parse(describedRaw) as unknown;
    if (!Array.isArray(described)) {
      const error = isRecord(described) && typeof described.$error === "string" ? described.$error : describedRaw;
      return fail(`functions 文件无效：${String(error)}`, codeFromMessage(String(error)));
    }
    for (const entry of described) {
      if (isRecord(entry) && typeof entry.name === "string" && Array.isArray(entry.params)) {
        arities.set(entry.name, entry.params.length);
      }
    }
  } catch {
    return fail(`describe_functions 返回非 JSON：${describedRaw.slice(0, 120)}`, "EXPR_PROTOCOL_ERROR");
  }

  // 引擎侧深检：注册（含逐个体检 body）后求值常量 "1"——不会执行任何用户表达式。
  const checkedRaw = kernel.evalWithFunctions("1", "{}", json, "checked");
  try {
    const parsed = JSON.parse(checkedRaw) as unknown;
    if (isRecord(parsed) && typeof parsed.$error === "string") {
      return fail(parsed.$error, codeFromMessage(parsed.$error));
    }
  } catch {
    return fail(`函数注册检查返回非 JSON：${checkedRaw.slice(0, 120)}`, "EXPR_PROTOCOL_ERROR");
  }

  const names = new Set(defs.map((def) => def.name));
  const deps = new Map<string, readonly string[]>();
  for (const def of defs) deps.set(def.name, calledNames(def.body, names));

  return {
    ok: true,
    functions: {
      version: 1,
      defs,
      json,
      names,
      arities,
      callPattern: buildCallPattern(names),
      deps,
    },
  };
}

const useCache = new WeakMap<MbelFunctions, Map<string, boolean>>();

/** 表达式是否（可能）调用了本函数集里的函数。文本判定 + 按表达式缓存。 */
export function usesUserFunctions(source: string, functions: MbelFunctions): boolean {
  if (functions.defs.length === 0) return false;
  let cache = useCache.get(functions);
  if (!cache) {
    cache = new Map();
    useCache.set(functions, cache);
  }
  const hit = cache.get(source);
  if (hit !== undefined) return hit;
  const value = functions.callPattern.test(source);
  if (cache.size >= 4096) cache.clear();
  cache.set(source, value);
  return value;
}

const subsetCache = new WeakMap<MbelFunctions, Map<string, MbelFunctions | null>>();

/**
 * 只含 `source` 传递依赖的函数子集；不调用 UDF 时返回 null。
 *
 * 作用：`eval_with_functions` 每次都重新注册整份函数集。一条规则通常只用 3–18 个
 * 函数，注册子集能显著降低 batch（逐行求值）的成本。子集按表达式缓存。
 */
export function functionsForSource(source: string, functions: MbelFunctions): MbelFunctions | null {
  if (!usesUserFunctions(source, functions)) return null;
  let cache = subsetCache.get(functions);
  if (!cache) {
    cache = new Map();
    subsetCache.set(functions, cache);
  }
  const hit = cache.get(source);
  if (hit !== undefined) return hit;

  const reachable = new Set<string>();
  const visit = (name: string): void => {
    if (reachable.has(name)) return;
    reachable.add(name);
    for (const dep of functions.deps.get(name) ?? []) visit(dep);
  };
  for (const name of calledNames(source, functions.names)) visit(name);

  let result: MbelFunctions | null;
  if (reachable.size === 0) {
    result = null;
  } else if (reachable.size === functions.defs.length) {
    result = functions;
  } else {
    const defs = functions.defs.filter((def) => reachable.has(def.name));
    const names = new Set(defs.map((def) => def.name));
    result = {
      version: 1,
      defs,
      json: canonicalJson(defs),
      names,
      arities: new Map(defs.map((def) => [def.name, functions.arities.get(def.name) ?? 0])),
      callPattern: buildCallPattern(names),
      deps: new Map(functions.deps),
    };
  }
  if (cache.size >= 512) cache.clear();
  cache.set(source, result);
  return result;
}
