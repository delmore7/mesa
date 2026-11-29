/**
 * pglite 数据源的查询引擎：把 PostgREST 风格的 `?select=&order=&limit=&offset=&<col>=eq.x`
 * 翻译成受控 SQL，直查服务端项目库的 `modu_app.*` 真表。
 *
 * 为什么需要这一层：页面（workbench）用 refine 的 dataProvider 发标准 PostgREST 请求，
 * 而服务端项目库是 PGlite（真 PG）。要让「页面读什么 = 命令写什么」，就必须由服务端
 * 把同一套查询语法翻译到自己的库上，而不是让浏览器各持一份副本。
 *
 * 安全边界（与 dataProxy 的既有纪律一致）：
 *  ① schema/表/列名一律走白名单正则，解析不出直接拒绝——绝不把用户串拼进 SQL；
 *  ② 只允许等值/不等值/IN/区间这几类条件，不解析任意表达式；
 *  ③ 值全部走占位符参数化——`in` 的值集合同样走**单个数组参数**（`= any($n)`），
 *     列表元素永不拼进 SQL 文本；
 *  ④ 聚合函数名只从 `AGGREGATES` 常量取（与 `OPERATORS`、`sqlTypeOf` 同一条纪律）：
 *     自由函数名会一路撞到 `pg_sleep` / `lo_import` 这类「能干活」的函数。
 */

/** 标识符白名单（dataProxy 的 CAS 路径同用一份——此前在 dataProxy 手抄过，conformance 纪律：一份实现） */
export const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;

/** 业务段 schema（B1 三段逻辑 schema 的 app 段；数据代理可读可写的唯一 schema） */
export const APP_SCHEMA = "modu_app";

/**
 * 保留段（B1 守卫显式化）：sys（骨架/身份/审计/outbox，表名前缀 `modu_sys_*` 与 public 管理面）
 * 与 rt（运行态段 schema `modu_rt`）永不进数据代理；显式点名拒绝，不靠 42P01 兜底——
 * single 布局三段同库后，物理隔离消失，段边界必须是显式守卫。
 */
export const RESERVED_SCHEMAS = new Set(["modu_sys", "modu_rt", "public", "pg_catalog", "information_schema"]);

/** 数据范围条件 IR（core 单源，铁律 7「同一个 filter builder」） */
import type { ScopeCondition } from "@modu/core/iam/scopeConditions.ts";
export type { ScopeCondition };

export class QueryError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "QueryError";
  }
}

export interface TableRef {
  schema: string;
  table: string;
}

/**
 * 解析资源名。接受 `modu_app.snapshot` 与裸 `snapshot` 两种形态
 * （spec 里写的是前者；PostgREST 客户端习惯后者）。
 */
export function parseResource(resource: string, defaultSchema = "modu_app"): TableRef {
  /*
   * refine 的 resource 会带数据源前缀（`project:modu_app.holding_detail`）。
   * 前缀是客户端概念，落库前必须剥掉——否则会被当成 schema 名拼进 SQL。
   */
  const withoutPrefix = resource.includes(":") ? resource.slice(resource.indexOf(":") + 1) : resource;
  const parts = withoutPrefix.split(".");
  if (parts.length > 2) throw new QueryError("RESOURCE_INVALID", `资源名层级过多：${resource}`);
  const [schema, table] = parts.length === 2 ? parts : [defaultSchema, parts[0]!];
  if (!IDENT.test(schema) || !IDENT.test(table)) {
    throw new QueryError("RESOURCE_INVALID", `资源名含非法标识符：${resource}`);
  }
  // B1 段白名单：业务资源只允许 modu_app（裸名缺省落到它）；sys/rt/系统 schema 显式拒绝
  if (schema !== APP_SCHEMA) {
    throw new QueryError(
      "RESOURCE_INVALID",
      RESERVED_SCHEMAS.has(schema)
        ? `资源 schema 越界（B1 段白名单）：${schema}.${table}——sys/rt 段永不进数据代理（跨段只读视图建在 modu_app 内）`
        : `资源 schema 不在业务段：${schema}.${table}（只允许 modu_app.* 或裸表名）`,
    );
  }
  return { schema, table };
}

/** 关系过滤（join filter v1）：FK 或 M2M 的 EXISTS 子查询，目标范围/权限由调用方先判 */
export interface RelationFilter {
  mainSchema: string;
  mainTable: string;
  mainColumn: string;
  targetSchema: string;
  targetTable: string;
  targetColumn: string;
  field: string;
  term: string;
  link?: { schema: string; table: string; fromColumn: string; toColumn: string };
  /** 目标资源的数据范围条件（已编译成 `字段=算子.值`；"false" 表示恒假） */
  targetScope?: ScopeCondition[];
}

/** 平铺关系投影（flat join v1）：FK 单值关系，left join 后把目标字段拍平成主行的一列 */
export interface FlatJoin {
  mainSchema: string;
  mainTable: string;
  mainColumn: string;
  targetSchema: string;
  targetTable: string;
  targetColumn: string;
  field: string;
  /** 输出列名（主行上的新字段） */
  as: string;
  targetScope?: ScopeCondition[];
}

/** 关系排序（join sort v1）：目标字段的标量/聚合子查询排序 */
export interface RelationSort {
  mainSchema: string;
  mainTable: string;
  mainColumn: string;
  targetSchema: string;
  targetTable: string;
  targetColumn: string;
  field: string;
  order: "asc" | "desc";
  link?: { schema: string; table: string; fromColumn: string; toColumn: string };
  targetScope?: ScopeCondition[];
}

/** 支持的过滤算子（PostgREST 风格 → SQL 算子） */
const OPERATORS: Record<string, string> = {
  eq: "=",
  neq: "<>",
  gt: ">",
  gte: ">=",
  lt: "<",
  lte: "<=",
  like: "like",
  ilike: "ilike",
  /** 集合：SQL 侧生成 `= any($n)`，值走单个数组参数（见 pushCondition） */
  in: "any",
  /** 仅支持 `is.null`（由 pushCondition 特殊处理）；其他 is.* 一律拒 */
  is: "is",
};

/**
 * 支持的聚合函数（单一映射常量）。
 *
 * 为什么必须是常量表而不是「正则放行几个单词」：聚合名最终会拼进 SQL 文本，
 * 白名单是唯一能同时守住「可校验可 diff」（铁律 4）和注入面的形态——加一个函数
 * 就改这一行，diff 里看得见，也进不了门禁的断言列表之外。
 */
export const AGGREGATES: Record<string, string> = {
  count: "count",
  sum: "sum",
  avg: "avg",
  min: "min",
  max: "max",
};

/**
 * 函数名是否在白名单里——用**自有属性**判定，不是 `in`。
 *
 * `fn in AGGREGATES` 会连原型链一起放行：`amount(toString)`、`amount(constructor)` 都能
 * 过检查，然后 `AGGREGATES["toString"]` 取到的是 `Object.prototype.toString`，被模板串拼成
 * `function toString() { [native code] }` 进 SQL——不是注入（拼进去的是固定原生码，不是用户串），
 * 但「白名单」名不副实，而且报的是 SQL 语法错而不是 AGG_FUNC。
 */
const isAggregateFn = (fn: string): boolean => Object.hasOwn(AGGREGATES, fn);

/** 总数口径（与外部 PostgREST 通道的 `countRows` / `estimateRows` 同三个值） */
export type CountMode = "exact" | "planned" | "estimated";

/**
 * 解析总数口径控制键 `?count=` 的**值**（不是 `Prefer` 头：hub 的 /api/data 只转发 query，
 * 收不到请求头，所以入站用控制键，出站转发给外部上游时才换成标准 `Prefer: count=`）。
 * 缺省 = 没问总数，返回 undefined；非空但不认识的值 = 显式失败——
 * 猜一个口径就等于替调用方决定要不要付计数的成本。
 */
export function parseCountMode(value: string | undefined | null): CountMode | undefined {
  if (value === undefined || value === null || value.trim() === "") return undefined;
  const mode = value.trim();
  if (mode === "exact" || mode === "planned" || mode === "estimated") return mode;
  throw new QueryError("COUNT_INVALID", `count=${mode} 不是合法口径（exact/planned/estimated）`);
}

/** select 里表示「这是分组键」的标记（不是聚合函数，所以不进 AGGREGATES） */
const GROUP_HINT = "group";

/**
 * 一个 select 片段是不是 modu 的**聚合形态**（`列(sum)` / `列(group)`）。
 *
 * 导出它而不是让调用方另写一份判断：聚合语法的定义只该有一处。代理在外部通道上要用它
 * 做闸门（自有库才解释这形态），自己写正则会和这里的白名单/分组标记迟早分叉——分叉的代价
 * 是有的请求绕过闸门、有的被误拒。
 * 括号里是**别的**东西（`department(name)`）就不算：那是上游自己的语义，照旧转发。
 */
export function isAggregateFragment(item: string): boolean {
  const open = item.indexOf("(");
  if (open < 0 || !item.endsWith(")")) return false;
  const fn = item.slice(open + 1, -1);
  return fn === GROUP_HINT || isAggregateFn(fn);
}

/** 整条 select 里是否出现聚合形态片段（外部通道的闸门用；不做合法性裁决） */
export function hasAggregateFragment(select: string | null): boolean {
  if (!select || select.trim() === "" || select.trim() === "*") return false;
  return select
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "")
    .some(isAggregateFragment);
}

/** 聚合计划（select 里的 `(group)` / `(sum)` 片段解析结果） */
export interface AggregatePlan {
  /** GROUP BY 列，顺序即默认稳定排序顺序 */
  groups: string[];
  aggregates: Array<{ column: string; fn: string }>;
  /**
   * 回给调用方的键名，与 SQL 里的内部别名 `__g0…` / `__a0…` 一一对应。
   * SQL 用位置别名（避免与真实列名撞车），但**界面不能读位置**：列顺序一改，
   * 「第 0 个聚合」就变成另一个数了。所以 `amount(sum)` 一律回 `amount_sum`，
   * 同一列的多个函数（`amount(sum),amount(avg)`）也不撞键。
   */
  outKeys: string[];
}

/**
 * 解析聚合 select。
 *
 * 进入聚合形态的条件：**出现 `列(group)`，或出现 `列(白名单函数)`**——所以
 * `select=amount(sum)`（整表一个合计，页尾那种）也能写，不必造一个假分组列。
 *
 * 与 embed（任务 D）的分界因此是**函数白名单**，不是猜括号里像什么：
 *  `department(name)` → `name` 不是聚合函数 → 关系展开；
 *  `amount(sum)` → `sum` 在 AGGREGATES 里 → 聚合。
 * 唯一会被读成聚合的 embed 写法是「关系 + 单个恰好叫 count/sum/min/max/avg 的列」
 * （`dept(count)`）。逃生口是显式的：**多写一列**（`dept(id,count)`）就不再是单函数片段；
 * 猜错的方向是「报 400 让调用方改」，不是静默返回另一个数。
 */
export function parseAggregatePlan(select: string | null, groupParam: string | null): AggregatePlan | undefined {
  if (!select || select.trim() === "" || select.trim() === "*") return undefined;
  const items = select.split(",").map((item) => item.trim()).filter((item) => item !== "");
  if (!items.some(isAggregateFragment)) return undefined;

  const groups: string[] = [];
  const aggregates: Array<{ column: string; fn: string }> = [];
  for (const item of items) {
    const open = item.indexOf("(");
    if (open < 0) {
      throw new QueryError(
        "AGG_FORM",
        `聚合查询里的非聚合列必须显式标 ${GROUP_HINT}：${item}（要取的是聚合值请写 ${item}(sum)）`,
      );
    }
    if (!item.endsWith(")")) throw new QueryError("AGG_FORM", `聚合片段括号不配对：${item}`);
    const column = item.slice(0, open);
    const fn = item.slice(open + 1, -1);
    if (!IDENT.test(column)) throw new QueryError("AGG_FORM", `聚合列名非法：${column}`);
    if (fn === GROUP_HINT) {
      if (!groups.includes(column)) groups.push(column);
      continue;
    }
    if (!isAggregateFn(fn)) {
      throw new QueryError("AGG_FUNC", `聚合函数 ${fn} 不在白名单（支持 ${Object.keys(AGGREGATES).join("/")}）`);
    }
    aggregates.push({ column, fn });
  }
  if (aggregates.length === 0) throw new QueryError("AGG_FORM", "只有 (group) 列、没有任何聚合列：分组查询至少要有一个是聚合的");

  /*
   * `group=` 决定 GROUP BY / ORDER BY 的**顺序**（分页要确定性，否则同一请求两次
   * 拿到不同行）。它必须是 select 里已声明的 (group) 列的子集——不允许「按没读的列分组」，
   * 那会让界面读到折叠掉的数据。
   */
  if (groupParam) {
    const ordered = groupParam.split(",").map((item) => item.trim()).filter((item) => item !== "");
    for (const column of ordered) {
      if (!IDENT.test(column)) throw new QueryError("AGG_FORM", `group 列名非法：${column}`);
      if (!groups.includes(column)) throw new QueryError("AGG_FORM", `group 里的 ${column} 没在 select 标 (${GROUP_HINT})`);
    }
    if (ordered.length > 0) groups.sort((left, right) => ordered.indexOf(left) - ordered.indexOf(right));
  }

  const outKeys = [
    ...groups,
    ...aggregates.map((item) => `${item.column}_${item.fn}`),
  ];
  return { groups, aggregates, outKeys };
}

export interface BuiltQuery {
  sql: string;
  params: unknown[];
  /** 规范化后的列选择（用于结果裁剪与前端 metadata 对齐） */
  columns: string[] | undefined;
  /** 聚合形态时的计划；普通读为 undefined */
  aggregate?: AggregatePlan;
  /**
   * 键集分页的排序键（顺序即 ORDER BY 顺序）。
   * 缺省/`null` = 这张查询发不出游标（例如无分组的整表聚合，本来就只有一行）。
   */
  pagingKeys?: SortKey[] | null;
  /** 实际生效的 `limit`（判断「这一页是否吃满」→ 才发下一页游标） */
  limit?: number;
}

/*
 * ---------------------------------------------------------------------------
 * 键集分页（keyset / cursor）
 *
 * 为什么要它：`offset` 的每一页都要先扫过前 offset 行再丢掉，第 2000 页比第 1 页
 * 贵 2000 倍；而「下一批」的真需求永远是「接着上一行的键往后走」，与它是第几页无关。
 * 深翻页在 10 万行上是实测出来的成本曲线（verify-perf：offset=50000 已到十几毫秒），
 * 换游标后每页都只付一页的钱。
 *
 * 三条纪律：
 *  ① **游标绑定排序**：游标里带着它自己的键列与方向，与本次请求的排序逐列比对；
 *     不一致就 422，不「按新排序继续翻」——那会静默漏行或重行。
 *  ② **NULL 不是 bug**：PG 默认 asc→NULLS LAST、desc→NULLS FIRST，ORDER BY 里把这条
 *     写死（`nulls last`/`nulls first`），谓词按同一规则展开。两边不同源就会跳行。
 *  ③ **值一律走占位符**：游标是客户端回传的东西，列名先用 IDENT 校验、值全部参数化，
 *     不拼进 SQL 文本。
 * ------------------------------------------------------------------------- */

/** 一个排序键：列 + 方向（方向决定「严格在后」是 `>` 还是 `<`） */
export interface SortKey {
  column: string;
  dir: "asc" | "desc";
}

/** 解码后的游标 */
export interface CursorPayload {
  keys: SortKey[];
  values: unknown[];
}

/** 游标能承载的键值类型（PGlite 回 Date → ISO 字符串，numeric → 十进制字符串，都落在这里） */
function isCursorValue(value: unknown): boolean {
  return value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

/**
 * `base64url(JSON)`。用 base64url 而不是裸 JSON：游标要进 URL query，
 * 里面可能有引号/反斜杠/中文，编码比「指望调用方正确转义」可靠。
 */
export function encodeCursor(keys: SortKey[], values: unknown[]): string | null {
  if (keys.length === 0 || keys.length !== values.length) return null;
  if (!values.every(isCursorValue)) return null;
  const payload = { k: keys.map((key) => [key.column, key.dir]), v: values };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

/** 解游标：形态非法一律 `CURSOR_INVALID`（不退回第一页——那会让「翻页」静默变成「重看」） */
export function decodeCursor(raw: string): CursorPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw new QueryError("CURSOR_INVALID", "cursor 不是合法的 base64url JSON（游标由服务端发，客户端只回传，不自己拼）");
  }
  const shape = parsed as { k?: unknown; v?: unknown } | null;
  if (!shape || !Array.isArray(shape.k) || !Array.isArray(shape.v) || shape.k.length === 0 || shape.k.length !== shape.v.length) {
    throw new QueryError("CURSOR_INVALID", "cursor 形态非法：需要等长的 k（排序键）与 v（上一行各键的值）");
  }
  const keys: SortKey[] = [];
  for (const item of shape.k) {
    if (!Array.isArray(item) || typeof item[0] !== "string" || !IDENT.test(item[0]) || (item[1] !== "asc" && item[1] !== "desc")) {
      throw new QueryError("CURSOR_INVALID", `cursor 里的排序键非法：${JSON.stringify(item)}`);
    }
    keys.push({ column: item[0], dir: item[1] });
  }
  const values = shape.v;
  if (!values.every(isCursorValue)) throw new QueryError("CURSOR_UNSUPPORTED", "cursor 键值只支持标量（文本/数/布尔/null）；对象、数组、二进制列不能作分页键");
  return { keys, values };
}

/** 排序键 → ORDER BY 片段（NULL 位置写死，和下面的谓词同源） */
function orderBySql(keys: SortKey[]): string {
  return keys.map((key) => `"${key.column}" ${key.dir} ${key.dir === "asc" ? "nulls last" : "nulls first"}`).join(", ");
}

/** 两键是否逐列相同（游标与本次请求的排序必须一模一样） */
export function sameSortKeys(a: SortKey[], b: SortKey[]): boolean {
  return a.length === b.length && a.every((key, i) => key.column === b[i]!.column && key.dir === b[i]!.dir);
}

/**
 * 「严格在上一行之后」的谓词（逐列展开的字典序 OR 链）。
 *
 * 第 i 个分支 = 前 i-1 列都相等，且第 i 列排在游标值之后。
 * asc（NULLS LAST）：非空值之后是「更大者 + 所有 NULL」；空值之后什么都没有。
 * desc（NULLS FIRST）：非空值之后是「更小者」（NULL 在前面，不算后面）；空值之后是「所有非空值」。
 */
function keysetPredicate(keys: SortKey[], values: unknown[], params: unknown[]): string {
  const branches: string[] = [];
  for (let i = 0; i < keys.length; i += 1) {
    const prefix: string[] = [];
    for (let j = 0; j < i; j += 1) {
      const column = keys[j]!.column;
      const value = values[j];
      if (value === null) prefix.push(`"${column}" is null`);
      else {
        params.push(value);
        prefix.push(`"${column}" = $${params.length}`);
      }
    }
    const column = keys[i]!.column;
    const value = values[i];
    const tail: string[] = [];
    if (keys[i]!.dir === "asc") {
      if (value === null) continue; // asc + NULLS LAST：NULL 已经排在最后，这一列之后没有东西
      params.push(value);
      tail.push(`"${column}" > $${params.length} or "${column}" is null`);
    } else if (value === null) {
      tail.push(`"${column}" is not null`); // desc + NULLS FIRST：NULL 之后就是全部非空值
    } else {
      params.push(value);
      tail.push(`"${column}" < $${params.length}`);
    }
    branches.push([...prefix, `(${tail.join(" or ")})`].join(" and "));
  }
  // 一个分支都推不出来 = 上一行已经是最后一行（asc 且所有键都是 NULL）→ 空集，不是「不过滤」
  if (branches.length === 0) return "false";
  return `(${branches.join(" or ")})`;
}

/**
 * 下一页游标。**三种返回值不能糊在一起**：
 *  - 字符串 = 还能往后翻（这一批吃满了 `limit`）；
 *  - `null` = 到底了（没吃满就是最后一批）——界面该把「下一页」置灰；
 *  - `undefined` = **这条查询发不出游标**（无稳定键、整表聚合、或投影里没带排序列），
 *    和「到底了」不同：这里连「后面还有没有」都不知道。
 *
 * 聚合形态的分组列在 SQL 里是 `__g0…` 位置别名，所以要在**改名前**的原始行上取值。
 */
export function nextCursorOf(built: BuiltQuery, rawRows: Record<string, unknown>[]): string | null | undefined {
  const keys = built.pagingKeys;
  if (!keys || keys.length === 0) return undefined;
  if (built.limit === undefined) return undefined;
  /*
   * 排序列没进投影就取不到键值。此时不能报「到底了」（那是 null），也不能补一个空游标
   * 让客户端死循环——只能诚实地说「这条路发不出游标」，并让带 cursor 的请求提前报错。
   */
  const projection = built.columns;
  if (!built.aggregate && projection && keys.some((key) => !projection.includes(key.column))) return undefined;
  if (rawRows.length < built.limit) return null;
  const last = rawRows[rawRows.length - 1];
  if (!last) return null;
  const plan = built.aggregate;
  const values = keys.map((key) => {
    if (!plan) return last[key.column];
    const index = plan.groups.indexOf(key.column);
    return index >= 0 ? last[`__g${index}`] : undefined;
  });
  const cursor = encodeCursor(keys, values);
  // 键值是不支持标量的类型（jsonb/bytea/数组）：同样是「发不出」，不是「到底」
  return cursor === null ? undefined : cursor;
}

/**
 * 数据范围 IR → SQL 片段（铁律 7 的**唯一 SQL 渲染路径**）。
 *
 * 为什么直接吃 IR 而不是 PostgREST 文本：旧链路是 scopeConditions（IR）→
 * `projectDbScopeParts`（IR→文本）→ compileWhere 按 `indexOf("=")` 再解析回 SQL——
 * 中间那趟文本往返是两处手抄 renderer + 一处 fail-closed 再解析，且 constFalse 在
 * 文本通道上只能是「魔法串」（uuid/integer 列上是类型转换报错，不是假）。
 * 直接渲染 IR：constFalse 落成 SQL 的 `false`（与列类型无关地返回空集），orgIn 走
 * `= any($n::text[])` 单数组参数（与 pgWhere 同形状，verify:scope 对拍的就是它）。
 *
 * memberOf 必须先由 dataProxy 的 resolveMemberConditions 解析（要查关系表），
 * 到这里还没解析 = 调用顺序错误，fail-closed 抛错而不是放成不限制。
 */
export function scopeWhere(
  conditions: ScopeCondition[],
  params: unknown[],
  alias?: string,
): { clauses: string[]; impossible: boolean } {
  const quote = (field: string): string => {
    if (!IDENT.test(field)) throw new QueryError("SCOPE_INVALID", `数据范围字段名非法：${field}`);
    return alias ? `"${alias}"."${field}"` : `"${field}"`;
  };
  const clauses: string[] = [];
  for (const condition of conditions) {
    if (condition.kind === "orgIn") {
      params.push(condition.values);
      clauses.push(`${quote(condition.field)} = any($${params.length}::text[])`);
    } else if (condition.kind === "ownerEq" || condition.kind === "tenantEq") {
      params.push(condition.value);
      clauses.push(`${quote(condition.field)} = $${params.length}`);
    } else if (condition.kind === "memberOf") {
      throw new QueryError("SCOPE_MEMBER_UNRESOLVED", "memberOf 条件未解析（先过 resolveMemberConditions 再进 SQL 渲染）");
    }
    // constFalse 不在这里产出片段：调用方按 impossible 统一下推 `false`
  }
  return { clauses, impossible: conditions.some((condition) => condition.kind === "constFalse") };
}

/** WHERE 的编译（用户条件 + 服务端范围条件 + 恒假条件），主查询与总数查询共用同一份 */
function compileWhere(
  query: URLSearchParams,
  options: { extraConditions?: string[]; scope?: ScopeCondition[]; impossible?: boolean; relationFilters?: RelationFilter[] } = {},
): { clauses: string[]; params: unknown[] } {
  const params: unknown[] = [];
  const where: string[] = [];

  // ---- 过滤条件：col=op.value（PostgREST 语法）----
  for (const [key, raw] of query.entries()) {
    if (RESERVED.has(key)) continue;
    if (!IDENT.test(key)) throw new QueryError("FILTER_INVALID", `过滤字段名非法：${key}`);
    // 逗号分隔的同一字段多值 = OR（PostgREST 语义）；括号内的逗号不算分隔（`in.(a,b)` 是一个值集合）
    const clauses: string[] = [];
    for (const term of splitTerms(raw)) {
      clauses.push(pushCondition(key, term, params));
    }
    if (clauses.length === 1) where.push(clauses[0]!);
    else where.push(`(${clauses.join(" or ")})`);
  }

  // ---- 逻辑组：and / or（页面 where 的同一字段多条件走 and）----
  for (const key of ["and", "or"]) {
    const raw = query.get(key);
    if (raw === null) continue;
    const terms = parseLogicalTerms(raw);
    const clauses = terms.map(({ field, term }) => pushCondition(field, term, params));
    if (clauses.length > 0) where.push(`(${clauses.join(key === "and" ? " and " : " or ")})`);
  }

  // ---- join filter：EXISTS 子查询（目标权限/字段/范围由 dataProxy 先判）----
  for (const rel of options.relationFilters ?? []) {
    const alias = "jt";
    const conds: string[] = [];
    let from: string;
    if (rel.link) {
      from = `"${rel.link.schema}"."${rel.link.table}" "jl" join "${rel.targetSchema}"."${rel.targetTable}" "${alias}" on "${alias}"."${rel.targetColumn}" = "jl"."${rel.link.toColumn}"`;
      conds.push(`"jl"."${rel.link.fromColumn}" = "${rel.mainSchema}"."${rel.mainTable}"."${rel.mainColumn}"`);
    } else {
      from = `"${rel.targetSchema}"."${rel.targetTable}" "${alias}"`;
      conds.push(`"${alias}"."${rel.targetColumn}" = "${rel.mainSchema}"."${rel.mainTable}"."${rel.mainColumn}"`);
    }
    conds.push(pushCondition(rel.field, rel.term, params, alias));
    // 目标范围吃 IR（scopeWhere，铁律 7 同一渲染器）：constFalse 下推子查询里的 false
    const relScope = scopeWhere(rel.targetScope ?? [], params, alias);
    conds.push(...relScope.clauses);
    if (relScope.impossible) conds.push("false");
    where.push(`exists (select 1 from ${from} where ${conds.join(" and ")})`);
  }

  // ---- 数据范围条件（服务端注入，用户不可覆盖）----
  for (const condition of options.extraConditions ?? []) {
    const separator = condition.indexOf("=");
    const field = condition.slice(0, separator);
    /*
     * 翻译不出来就报错，**绝不静默跳过**。
     * 旧写法是 `continue`，而 orgIn 条件（`org_id=in.("o-a")`）当时不在算子表里，
     * 于是整条范围条件被丢掉——「范围内才可见」在 SQL 里退化成了「不过滤」。
     * 范围条件是安全条件，解析失败的唯一安全响应是拒绝请求（fail-closed）。
     */
    if (!IDENT.test(field) || separator <= 0) {
      throw new QueryError("SCOPE_INVALID", `数据范围条件形态非法：${condition}`);
    }
    where.push(pushCondition(field, condition.slice(separator + 1), params));
  }

  /*
   * 恒假条件（数据范围 = constFalse：orgIds 为空 / self 无 userId）。
   *
   * 不能用「一个不存在的值」来表达：列类型是 uuid/integer 时，`id = '__scope_never__'`
   * 在 PG 里不是假条件，而是**类型转换报错**（500）。「这个人一行都不该看见」必须与列类型
   * 无关地返回空集，所以直接下推 SQL 的 `false`。
   */
  if (options.impossible) where.push("false");

  // ---- 数据范围 IR（铁律 7：scope 直接渲染 SQL，不再经 PostgREST 文本往返）----
  const scopeRendered = options.scope ? scopeWhere(options.scope, params) : { clauses: [], impossible: false };
  where.push(...scopeRendered.clauses);
  if (scopeRendered.impossible) where.push("false");

  return { clauses: where, params };
}

/** 关系排序的标量/聚合子查询：FK 直接取目标字段；M2M 取 min/max 保证确定序 */
function relationSortExpr(rel: RelationSort, params: unknown[]): string {
  const alias = "jt";
  const conds: string[] = [];
  let from: string;
  if (rel.link) {
    const aggregate = rel.order === "desc" ? "max" : "min";
    from = `"${rel.link.schema}"."${rel.link.table}" "jl" join "${rel.targetSchema}"."${rel.targetTable}" "${alias}" on "${alias}"."${rel.targetColumn}" = "jl"."${rel.link.toColumn}"`;
    conds.push(`"jl"."${rel.link.fromColumn}" = "${rel.mainSchema}"."${rel.mainTable}"."${rel.mainColumn}"`);
    const linkScope = scopeWhere(rel.targetScope ?? [], params, alias);
    conds.push(...linkScope.clauses);
    if (linkScope.impossible) conds.push("false");
    return `(select ${aggregate}("${alias}"."${rel.field}") from ${from} where ${conds.join(" and ")})`;
  }
  from = `"${rel.targetSchema}"."${rel.targetTable}" "${alias}"`;
  conds.push(`"${alias}"."${rel.targetColumn}" = "${rel.mainSchema}"."${rel.mainTable}"."${rel.mainColumn}"`);
  const sortScope = scopeWhere(rel.targetScope ?? [], params, alias);
  conds.push(...sortScope.clauses);
  if (sortScope.impossible) conds.push("false");
  return `(select "${alias}"."${rel.field}" from ${from} where ${conds.join(" and ")})`;
}

/**
 * 构造 select。返回的 SQL 不含分号，便于包进事务。
 *
 * `scope` 是服务端数据范围 IR（ScopeCondition[]，core 单源）——与用户条件用 AND 合并，
 * 范围条件不能被用户查询绕开；`extraConditions` 保留给非范围的服务端注入条件
 * （如软删除 `deleted_at=is.null`），不再承担范围条件的文本往返。
 */
export function buildSelect(
  ref: TableRef,
  query: URLSearchParams,
  options: { extraConditions?: string[]; scope?: ScopeCondition[]; maxRows?: number; defaultLimit?: number; impossible?: boolean; relationFilters?: RelationFilter[]; relationSorts?: RelationSort[]; flatJoins?: FlatJoin[] } = {},
): BuiltQuery {
  const select = query.get("select");
  const plan = parseAggregatePlan(select, query.get("group"));

  // ---- 列选择：select=a,b,c 或 * ----
  let columns: string[] | undefined;
  if (!plan) {
    if (select && select.trim() !== "" && select.trim() !== "*") {
      const list = select.split(",").map((item) => item.trim()).filter(Boolean);
      for (const column of list) {
        if (!IDENT.test(column)) throw new QueryError("SELECT_INVALID", `select 含非法列名：${column}`);
      }
      columns = list;
    }
  }

  const compiled = compileWhere(query, options);
  const where = compiled.clauses;
  const params = compiled.params;

  // ---- 排序（与键集分页的排序键同源：ORDER BY 和游标谓词必须是同一串键）----
  const rawOrder = query.get("order");
  const orderItems = (rawOrder ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
  let pagingKeys: SortKey[] | null = null;
  let orderBy = "";

  if (plan) {
    if ((options.flatJoins ?? []).length > 0) {
      throw new QueryError("AGG_JOIN_UNSUPPORTED", "聚合查询不支持平铺关系投影（分组后的行形状没有稳定的一行可关联）");
    }
    if ((options.relationSorts ?? []).length > 0) {
      throw new QueryError("AGG_ORDER", "聚合查询不支持关系排序（分组后行形状没有稳定的一行可关联）");
    }
    /*
     * 聚合形态的排序只认**分组列**：`(sum)` 之类的聚合值不能进 ORDER BY（PG 会拒），
     * 而按未分组的裸列排序更是没有意义——分组后那一列已经没有「这一行的值」了。
     */
    for (const item of orderItems) {
      const separator = item.includes(":") ? ":" : ".";
      const column = item.split(separator)[0] ?? "";
      if (!plan.groups.includes(column)) {
        throw new QueryError("AGG_ORDER", `聚合查询只能按分组列排序：${column}（分组列 = ${plan.groups.join("/") || "无"}）`);
      }
    }
    /*
     * 分组列本身就是唯一的（GROUP BY 出来的行不会撞键），所以分组列直接当游标键，
     * 不需要再补 `id`——补了反而引用一个分组后不存在的列。
     * 整表聚合（无分组）恒一行：没有「下一页」，pagingKeys 留 null。
     */
    if (plan.groups.length > 0) {
      pagingKeys = plan.groups.map((column) => ({ column, dir: orderDirection(orderItems, column) }));
      orderBy = ` order by ${orderBySql(pagingKeys)}`;
    }
  } else {
    const items: SortKey[] = [];
    for (const item of orderItems) {
      // 两种写法都收：refine 用 `field:desc`，PostgREST 用 `field.desc`
      const separator = item.includes(":") ? ":" : ".";
      const [column, direction] = item.split(separator);
      if (!column || !IDENT.test(column)) throw new QueryError("ORDER_INVALID", `order 含非法列名：${item}`);
      items.push({ column, dir: String(direction ?? "asc").toLowerCase() === "desc" ? "desc" : "asc" });
    }
    /*
     * 关系排序（join sort v1）：目标字段用标量/聚合子查询排序。
     * 它不是一个真实列，接不住键集游标（pagingKeys 留 null，带 cursor 会被
     * PAGING_CONFLICT 拒掉），但 offset/range 分页照常可用。
     */
    const relationSorts = options.relationSorts ?? [];
    if (relationSorts.length > 0) {
      const parts = items.map(({ column, dir }) => `"${column}" ${dir} ${dir === "asc" ? "nulls last" : "nulls first"}`);
      for (const rel of relationSorts) {
        const direction = rel.order === "asc" ? "asc nulls last" : "desc nulls first";
        parts.push(`${relationSortExpr(rel, params)} ${direction}`);
      }
      if (!items.some((item) => item.column === "id")) parts.push('"id" asc nulls last');
      pagingKeys = null;
      orderBy = ` order by ${parts.join(", ")}`;
    } else {
      /*
       * 末尾补主键 `id` 兜底：排序不唯一时（同一天 200 行），两次查询之间这批行的顺序
       * 可以变——`offset` 分页会重复或漏行，游标分页更直接：同一组键值「严格在后」会把
       * 所有键值相同的行一次跳掉。没有显式 order 时原来也只有 `order by "id" asc`，同源。
       */
      if (!items.some((item) => item.column === "id")) items.push({ column: "id", dir: "asc" });
      pagingKeys = items;
      orderBy = ` order by ${orderBySql(items)}`;
    }
  }

  // ---- 游标：与 range/offset 互斥，且必须绑定发出它的那串排序键 ----
  const rawCursor = query.get("cursor");
  let keyset: string | null = null;
  if (rawCursor !== null) {
    if (query.get("range") !== null || query.get("offset") !== null) {
      throw new QueryError("PAGING_CONFLICT", "cursor 与 offset/range 互斥：键集分页只回答「接着这行走」，不接受行号");
    }
    if (!pagingKeys) throw new QueryError("PAGING_CONFLICT", "这个查询没有稳定排序键（整表聚合恒一行），接不住游标");
    const cursor = decodeCursor(rawCursor);
    if (!sameSortKeys(cursor.keys, pagingKeys)) {
      const render = (keys: SortKey[]) => keys.map((key) => `${key.column} ${key.dir}`).join(", ");
      throw new QueryError("CURSOR_MISMATCH", `游标是按「${render(cursor.keys)}」发的，本次排序是「${render(pagingKeys)}」：换排序等于换队列，请回第一页重新取游标`);
    }
    /*
     * 接游标 = 承诺还能发下一个游标。排序列没在 `select` 里就取不到键值，
     * 这一跳能读、下一跳就断了——与其让界面莫名停在第 2 页，不如当场说清。
     */
    if (!plan && columns && pagingKeys.some((key) => !columns.includes(key.column))) {
      const missing = pagingKeys.filter((key) => !columns.includes(key.column)).map((key) => key.column);
      throw new QueryError("PAGING_KEYS_MISSING", `游标分页要求 select 带上全部排序列，缺少：${missing.join("/")}（否则下一页的游标发不出来）`);
    }
    keyset = keysetPredicate(cursor.keys, cursor.values, params);
  }

  // ---- 分页：range=[start,end]（refine）或 limit/offset（PostgREST）----
  const maxRows = options.maxRows ?? 5000;
  let limit = options.defaultLimit ?? maxRows;
  let offset = 0;

  const rawRange = query.get("range");
  if (rawRange !== null) {
    // refine 的 range 是**闭区间** [start, end]，转成 limit 要 +1
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawRange);
    } catch {
      throw new QueryError("PAGING_INVALID", `range 不是合法 JSON：${rawRange}`);
    }
    if (!Array.isArray(parsed) || parsed.length !== 2) {
      throw new QueryError("PAGING_INVALID", `range 必须是 [start, end]：${rawRange}`);
    }
    const start = Number(parsed[0]);
    const end = Number(parsed[1]);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) {
      throw new QueryError("PAGING_INVALID", `range 非法：${rawRange}`);
    }
    offset = start;
    limit = Math.min(end - start + 1, maxRows);
  }

  const rawLimit = query.get("limit");
  const rawOffset = query.get("offset");
  if (rawLimit !== null) {
    const parsed = Number.parseInt(rawLimit, 10);
    if (!Number.isFinite(parsed) || parsed < 0) throw new QueryError("PAGING_INVALID", `limit 非法：${rawLimit}`);
    limit = Math.min(parsed, maxRows);
  }
  if (rawOffset !== null) {
    const parsed = Number.parseInt(rawOffset, 10);
    if (!Number.isFinite(parsed) || parsed < 0) throw new QueryError("PAGING_INVALID", `offset 非法：${rawOffset}`);
    offset = parsed;
  }

  /*
   * 游标谓词并进 WHERE 的**末尾**：compileWhere 的参数先入列，键集参数后入列，
   * 与 SQL 文本里 `$1…$n` 的出现顺序一致（错位会把值绑到别的列上）。
   */
  const conditions = keyset ? [...where, keyset] : where;
  const whereSql = conditions.length > 0 ? ` where ${conditions.join(" and ")}` : "";
  const paging = ` limit ${limit} offset ${offset}`;

  if (plan) {
    const projection = [
      ...plan.groups.map((column, index) => `"${column}" as __g${index}`),
      ...plan.aggregates.map((item, index) => `${AGGREGATES[item.fn]}("${item.column}") as __a${index}`),
    ].join(", ");
    const groupBy = plan.groups.length > 0 ? ` group by ${plan.groups.map((column) => `"${column}"`).join(", ")}` : "";
    const sql = `select ${projection} from "${ref.schema}"."${ref.table}"${whereSql}${groupBy}${orderBy}${paging}`;
    return { sql, params, columns: undefined, aggregate: plan, pagingKeys, limit };
  }

  const flatJoins = options.flatJoins ?? [];
  const joinSql = flatJoins.map((join, index) => {
    const alias = `fj${index}`;
    // 子查询里是**裸列**（select 出来的投影列），范围条件不带别名——与 pushCondition 原写法同口径
    const flatScope = scopeWhere(join.targetScope ?? [], params);
    const scopes: string[] = [...flatScope.clauses];
    if (flatScope.impossible) scopes.push("false");
    // 目标先投影成 (join_key, as) 再 left join：目标列名不会与主表撞名（如两边都有 name）。
    const subquery = `select "${join.targetColumn}" as "join_key", "${join.field}" as "${join.as}" from "${join.targetSchema}"."${join.targetTable}"${scopes.length > 0 ? ` where ${scopes.join(" and ")}` : ""}`;
    return ` left join (${subquery}) "${alias}" on "${alias}"."join_key" = "${join.mainSchema}"."${join.mainTable}"."${join.mainColumn}"`;
  }).join("");
  const flatProjection = flatJoins.map((join, index) => `"fj${index}"."${join.as}" as "${join.as}"`);
  const projection = [...(columns ? columns.map((column) => `"${column}"`) : ["*"]), ...flatProjection].join(", ");
  const sql = `select ${projection} from "${ref.schema}"."${ref.table}"${joinSql}${whereSql}${orderBy}${paging}`;
  return { sql, params, columns, pagingKeys, limit };
}

/** `order=a.desc,b.asc` 里取某列的方向，没写就是 asc */
function orderDirection(items: string[], column: string): "asc" | "desc" {
  const hit = items.find((item) => (item.includes(":") ? item.split(":")[0] : item.split(".")[0]) === column);
  if (!hit) return "asc";
  return String(hit.split(/[:.]/)[1] ?? "asc").toLowerCase() === "desc" ? "desc" : "asc";
}

/**
 * 独立总数查询（v1 不用窗口函数：一条 count 就是一次 count，形状可控可测）。
 *
 * 聚合形态下「总数」是**组的数量**，不是原始行数——所以必须裹一层子查询，
 * 不能拿主表的 count(*) 冒充（那会把「1000 行分成 3 组」报成 1000）。
 * 与 `Prefer: count=…` 同源的还有 embed 的 `count` 聚合列：`id(count)` 是这一组的
 * 成员数，Content-Range 的总数是组数，两者不同源、不能互换（roadmap §5.2 的歧义条款）。
 */
export function buildCount(
  ref: TableRef,
  query: URLSearchParams,
  options: { extraConditions?: string[]; scope?: ScopeCondition[]; impossible?: boolean; relationFilters?: RelationFilter[] } = {},
): BuiltQuery {
  const compiled = compileWhere(query, options);
  const whereSql = compiled.clauses.length > 0 ? ` where ${compiled.clauses.join(" and ")}` : "";
  const from = `from "${ref.schema}"."${ref.table}"`;
  const plan = parseAggregatePlan(query.get("select"), query.get("group"));
  if (plan && plan.groups.length > 0) {
    const groupBy = ` group by ${plan.groups.map((column) => `"${column}"`).join(", ")}`;
    // 组的**数量**：必须裹子查询，`select count(*) … group by x` 回的是每组多少行
    return { sql: `select count(*) from (select 1 ${from}${whereSql}${groupBy}) x`, params: compiled.params, columns: undefined };
  }
  return { sql: `select count(*) ${from}${whereSql}`, params: compiled.params, columns: undefined };
}

/**
 * `planned` / `estimated` 的口径：`pg_class.reltuples`（与外部通道
 * `postgrest/introspect.ts` 的 `estimateRows` 读的是同一个数，两条通道语义一致）。
 * 表名走 `to_regclass($1)` 参数化，不拼进 SQL 文本。
 *
 * 未 analyze 过的表 reltuples 是 -1：**这不是「0 行」**，返回 null 让上层写成 `*`。
 */
export function buildRelTuples(ref: TableRef): BuiltQuery {
  return {
    sql: `select reltuples::bigint as count from pg_class where oid = to_regclass($1)`,
    params: [`${ref.schema}.${ref.table}`],
    columns: undefined,
  };
}

/** 保留查询键（不参与过滤） */
const RESERVED = new Set([
  "select",
  "order",
  "limit",
  "offset",
  "range",
  // 聚合/计数的控制键：不挡掉就会被当成一个叫 group / count 的列去 WHERE
  "group",
  "count",
  // 键集分页的控制键：同理，`cursor=xxx` 不是「一个叫 cursor 的列等于 xxx」
  "cursor",
  "filter",
  "sort",
  "actor",
  "pk",
  "q",
  "expand",
  "schema",
  // 逻辑组：and=(a.gt.1,a.lt.9) / or=(a.eq.x,b.eq.y)；由 compileWhere 单独解析
  "and",
  "or",
  // join filter / sort：由 dataProxy 解析成 relationFilters / relationSorts
  "rel",
  "relorder",
  // 平铺关系投影：由 dataProxy 解析成 flatJoins
  "flat",
]);

/**
 * 这条请求**点名引用**了哪些列：过滤键（`列=算子.值`）+ 排序键（`列:desc` / `列.desc`）。
 *
 * 为什么由解析器导出、而不是调用方自己写一份：「什么算一个列名」有两个易分叉的判据——
 * 哪些查询键是控制键（`RESERVED`），以及 order 的分隔符怎么切。字段策略要按列名裁决
 * （见 dataProxy 的 `HIDDEN_FIELD_FILTER`），若代理另写一份名单，分叉的代价是
 * **有的请求绕过闸门**（漏一个控制键就等于把一个真列名当成了控制键，反之把一个控制键
 * 当成列名会自拒）。与 `hasAggregateFragment` 同一个纪律：闸门复用解析器自己的判据。
 *
 * 两条刻意的口径：
 *  - **非法列名不返回**：`a-b=eq.1` 这类由 `compileWhere` 报 `FILTER_INVALID`，这里不越权
 *    替它判定（否则一个语法错会伪装成权限错，排障时看不到真正的原因）；
 *  - **只看请求里写了的**：服务端注入的数据范围条件不在此列（它不属于「用户点名」），
 *    `buildSelect` 为游标兜底补的 `id` 同理。
 */
export function referencedColumns(query: URLSearchParams): { filters: string[]; orders: string[] } {
  const filters = new Set<string>();
  for (const field of logicalFields(query)) filters.add(field);
  for (const key of query.keys()) {
    if (RESERVED.has(key) || !IDENT.test(key)) continue;
    filters.add(key);
  }
  const orders = new Set<string>();
  for (const item of (query.get("order") ?? "").split(",")) {
    const entry = item.trim();
    if (entry === "") continue;
    // 与 buildSelect 同一份切法：refine 用 `列:desc`，PostgREST 用 `列.desc`
    const separator = entry.includes(":") ? ":" : ".";
    const column = entry.split(separator)[0] ?? "";
    if (column !== "" && IDENT.test(column)) orders.add(column);
  }
  return { filters: [...filters], orders: [...orders] };
}

function parseOperator(term: string): { op: string; value: string } | undefined {
  const index = term.indexOf(".");
  if (index <= 0) return undefined;
  const op = term.slice(0, index);
  /*
   * 自有属性判定，不用 `in`：`in` 连原型链一起放行，`label=constructor.eq.x` 会取到
   * `Object.prototype.constructor`（一个函数）再拼进 SQL 算子位——报的是 SQL 语法错，
   * 而不是「这个算子不支持」。判不出算子时退回**整串等值比较**（值走参数），是 fail-closed。
   */
  if (!Object.hasOwn(OPERATORS, op)) return undefined;
  return { op, value: term.slice(index + 1) };
}

/**
 * 同一字段的多个过滤值按顶层逗号切开（OR 语义）。
 * 括号与引号内部的逗号不切——否则 `dept_id=in.("a","b")` 会被切成两个非法片段。
 */
/** 逻辑组 `and=(a.gt.1,a.lt.9)` → [{field:"a", term:"gt.1"}, …]（只支持一层） */
function parseLogicalTerms(raw: string): Array<{ field: string; term: string }> {
  const trimmed = raw.trim();
  const inner = trimmed.startsWith("(") && trimmed.endsWith(")") ? trimmed.slice(1, -1) : trimmed;
  if (inner === "") throw new QueryError("FILTER_INVALID", "逻辑组不能为空");
  const out: Array<{ field: string; term: string }> = [];
  for (const item of splitTerms(inner)) {
    const dot = item.indexOf(".");
    if (dot <= 0) throw new QueryError("FILTER_INVALID", `逻辑组片段缺少 field.op.value：${item}`);
    const field = item.slice(0, dot);
    const term = item.slice(dot + 1);
    if (!IDENT.test(field)) throw new QueryError("FILTER_INVALID", `逻辑组字段名非法：${field}`);
    out.push({ field, term });
  }
  return out;
}

/** 逻辑组里点名的所有列（字段策略闸门要与普通过滤同口径） */
function logicalFields(query: URLSearchParams): string[] {
  const out: string[] = [];
  for (const key of ["and", "or"]) {
    const raw = query.get(key);
    if (raw === null) continue;
    for (const item of parseLogicalTerms(raw)) out.push(item.field);
  }
  return out;
}

function splitTerms(raw: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quoted = false;
  let current = "";
  for (const char of raw) {
    if (char === '"') {
      quoted = !quoted;
      current += char;
      continue;
    }
    if (!quoted && char === "(") depth += 1;
    if (!quoted && char === ")" && depth > 0) depth -= 1;
    if (!quoted && char === "," && depth === 0) {
      out.push(current);
      current = "";
      continue;
    }
    current += char;
  }
  out.push(current);
  return out.filter((item) => item !== "");
}

/** `in.(a,"b,c")` → 值数组（元素去掉外层引号，类型走 coerce） */
function parseInList(value: string): string[] {
  const inner = value.startsWith("(") && value.endsWith(")") ? value.slice(1, -1) : value;
  if (inner.trim() === "") throw new QueryError("FILTER_INVALID", "in 的值集合为空（空集合请让调用方自己判定，不要发 in.()）");
  return splitTerms(inner).map((item) => (item.startsWith('"') && item.endsWith('"') && item.length > 1 ? item.slice(1, -1) : item));
}

/**
 * 把 `col` + 一个条件片段（`op.value` 或裸值）编译成 SQL 片段并把值推进 params。
 *
 * 用户条件与服务端注入的范围条件走**同一个**函数：范围条件不可能因为「另一条代码路径
 * 不认识这个算子」而被丢掉——这正是 embed 之前最容易长出来的洞。
 */
function pushCondition(column: string, term: string, params: unknown[], alias?: string): string {
  const ident = alias ? `"${alias}"."${column}"` : `"${column}"`;
  const parsed = parseOperator(term);
  if (!parsed) {
    params.push(term);
    return `${ident} = $${params.length}`;
  }
  const { op, value } = parsed;
  const sqlOp = OPERATORS[op];
  if (!sqlOp) throw new QueryError("FILTER_INVALID", `不支持的算子：${op}（支持 ${Object.keys(OPERATORS).join("/")}）`);
  if (op === "is") {
    if (value !== "null") throw new QueryError("FILTER_INVALID", `is 只支持 null（收到 is.${value}）；布尔/非空判断请用 eq`);
    return `${ident} is null`;
  }
  if (op === "in") {
    params.push(parseInList(value).map(coerce));
    return `${ident} = any($${params.length})`;
  }
  // like/ilike 保留原文（通配符由调用方给），其余按值类型归一
  params.push(op === "like" || op === "ilike" ? value : coerce(value));
  return `${ident} ${sqlOp} $${params.length}`;
}

/** 值类型归一：`null` 字面量、布尔、数字、其余按字符串 */
function coerce(value: string): unknown {
  if (value === "null") return null;
  if (value === "true") return true;
  if (value === "false") return false;
  // 前导零的整数串（工号 0130、区号 021…）保持字符串：Number() 会把 0130 变成 130，
  // 对 varchar 列的等值过滤从此永不匹配——业务键的字面形态就是它的身份（L152 运行态发现）。
  if (/^-?0\d+/.test(value)) return value;
  if (value !== "" && !Number.isNaN(Number(value)) && /^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  return value;
}

/** 插入：只写请求体里的列（列名白名单校验） */
export function buildInsert(ref: TableRef, body: Record<string, unknown>): { sql: string; params: unknown[] } {
  const keys = Object.keys(body);
  if (keys.length === 0) throw new QueryError("BODY_EMPTY", "insert 请求体为空");
  for (const key of keys) {
    if (!IDENT.test(key)) throw new QueryError("COLUMN_INVALID", `字段名非法：${key}`);
  }
  const columns = keys.map((key) => `"${key}"`).join(", ");
  const placeholders = keys.map((_, index) => `$${index + 1}`).join(", ");
  const params = keys.map((key) => encodeValue(body[key]));
  return { sql: `insert into "${ref.schema}"."${ref.table}" (${columns}) values (${placeholders}) returning *`, params };
}

/**
 * 更新：按 id 定位（与命令的 persist 语义一致）。
 *
 * `scope`（数据范围 IR）：**写路径同样下推**——铁律 7 的 data_scope 不是读路径专属。
 * 旧实现在 read() 上算出范围条件、write() 上也算（dataProxy:2009）却传给一个只认
 * GET 分支的参数：知道行 id 就能跨 own_org 边界 PATCH/DELETE。现在范围条件真正
 * 进 UPDATE/DELETE 的 WHERE；0 行命中由调用方按「目标不存在」回 404（与 casUpdate
 * 的 ROW_NOT_FOUND 语义一致，写失败闭合、不静默假装成功）。
 */
export function buildUpdate(ref: TableRef, id: string, body: Record<string, unknown>, options: { scope?: ScopeCondition[] } = {}): { sql: string; params: unknown[] } {
  const keys = Object.keys(body).filter((key) => key !== "id");
  if (keys.length === 0) throw new QueryError("BODY_EMPTY", "update 请求体没有可写字段");
  for (const key of keys) {
    if (!IDENT.test(key)) throw new QueryError("COLUMN_INVALID", `字段名非法：${key}`);
  }
  const sets = keys.map((key, index) => `"${key}" = $${index + 2}`).join(", ");
  const params: unknown[] = [id, ...keys.map((key) => encodeValue(body[key]))];
  const rendered = options.scope ? scopeWhere(options.scope, params) : { clauses: [], impossible: false };
  const conditions = [`"id" = $1`, ...rendered.clauses];
  if (rendered.impossible) conditions.push("false");
  return { sql: `update "${ref.schema}"."${ref.table}" set ${sets} where ${conditions.join(" and ")} returning *`, params };
}

/** 删除：按 id 定位 + 数据范围下推（语义与 buildUpdate 同，见上） */
export function buildDelete(ref: TableRef, id: string, options: { scope?: ScopeCondition[] } = {}): { sql: string; params: unknown[] } {
  const params: unknown[] = [id];
  const rendered = options.scope ? scopeWhere(options.scope, params) : { clauses: [], impossible: false };
  const conditions = [`"id" = $1`, ...rendered.clauses];
  if (rendered.impossible) conditions.push("false");
  return { sql: `delete from "${ref.schema}"."${ref.table}" where ${conditions.join(" and ")} returning *`, params };
}

/** 对象/数组要序列化（PGlite 不接受裸对象参数）；CAS 路径（dataProxy.casUpdate）同用一份 */
export function encodeValue(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (typeof value === "object") return JSON.stringify(value);
  return value;
}
