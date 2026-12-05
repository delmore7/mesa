/**
 * 数据源代理（server-runtime.md §3；P0#2 读下推 + P0#3 写网关）。
 *
 * 数据源定义来自项目 `.modu/datasources.json`（脚手架约定）。三种 kind：
 *  - postgrest / rest：HTTP 转发（外部数据源，只读为主）；
 *  - **pglite：直查服务端项目库的 `modu_app.*` 真表**——这是「页面数据中心化到 PGlite」的通道：
 *    浏览器不再持有业务数据副本，页面读什么就是服务端库里有什么（与命令写入同源）。
 * 浏览器永不直连数据源——本代理是唯一的合法数据读写通道（铁律 2 v2.3）。
 *
 * 读：权限码 → ACL → 数据范围条件（scopeConditions，含租户）→ PostgREST 下推语法 →
 *     服务端解析凭据引用（tokenRef → 凭据后端 env/file/http，secret 不过浏览器）→ 字段裁剪 → 访问日志。
 * 写：白名单（`writable === true` 且非 readOnly）→ 权限 `.update`（动作名与权限矩阵同源，
 *     见 core/iam/model.ts 的 RESOURCE_ACTIONS）→ ACL → 字段 write →
 *     转发 → 审计必写。任一不过 → 403/422 且零外联。
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import type { Authorizer } from "./auth.ts";
import type { ScopeCondition } from "@modu/core/iam/scopeConditions.ts";
import { LINK_FROM_COLUMN, LINK_TO_COLUMN, MODEL_APP_SCHEMA, MODEL_VERSION_COLUMN, type ModelSpec } from "@modu/core/models/types.ts";
import { parseModelsFile } from "@modu/core/models/modelFile.ts";
import { resourcePermission } from "@modu/core/iam/model.ts";
import type { PgliteCommandStore } from "./store.ts";
import type { ProjectDb } from "./projectDb.ts";
import { evalMbelSync, type MbelFunctions } from "@modu/core/mbel/bridge.ts";
import { APP_SCHEMA, QueryError, buildCount, buildDelete, buildInsert, buildRelTuples, buildSelect, buildUpdate, hasAggregateFragment, IDENT, nextCursorOf, parseAggregatePlan, parseCountMode, parseResource, referencedColumns, scopeWhere, type AggregatePlan, type CountMode, type FlatJoin, type RelationFilter, type RelationSort, type TableRef } from "./pgliteQuery.ts";
import { encodeValue } from "./pgliteQuery.ts";
import { createSecretStore, type SecretStore } from "./secretStore.ts";
import type { IamFileLoader } from "./iamFile.ts";
import { currentRuntimeHost, type RuntimeDataSourceRef } from "./runtimeHost.ts";

/**
 * 「转发前拒」能力的名字表（`caps()` 的键）：新增能力在这里加一个命名，
 * read()/write()/plan* 的 gate 按名问 `caps.xxx`，不各自嗅探 kind。
 */
type ChannelCapability = "cursor" | "aggregate" | "countEstimate" | "relationJoin" | "cas";

/** 与浏览器数据源定义的公共字段（`.modu/datasources.json` 条目） */
export interface ProxyDataSource {
  id: string;
  kind: string;
  label?: string;
  baseUrl?: string;
  readOnly?: boolean;
  /** 显式写白名单（缺省 false——配置只能收紧，永不放宽） */
  writable?: boolean;
  /** 可写资源白名单（缺省 = 全部资源） */
  writableResources?: string[];
  /** 凭据引用名（server 凭据后端解析：env 默认 / file / http KMS 兼容） */
  tokenRef?: string;
  /** Pro connector manifest id（.modu/connectors/<id>.json）；进程内宿主据此接管传输 */
  connector?: string;
  /** pglite kind 的 schema（缺省 modu_app） */
  schemas?: string[];
  /** pglite kind 单次查询最大行数（缺省 5000，防止一次拉全表） */
  maxRows?: number;
  /**
   * 单次请求超时（毫秒）。缺省取 `MODU_DS_TIMEOUT_MS`，再缺省 15000。
   *
   * 为什么必须统一：没有超时的出网请求会**永远挂着**——一个慢数据源能把命令管道
   * 的并发位全部占满，表现成「整个服务卡住」，而日志里什么都看不到（请求还没返回）。
   */
  timeoutMs?: number;
}

export interface DataProxyDeps {
  projectDir?: string;
  authorizer: Authorizer;
  store: PgliteCommandStore;
  /** 租户注入（P2#13；env MODU_TENANT_ID） */
  tenantId?: string;
  /** 凭据解析环境（多应用隔离：每个应用传自己的 env；缺省 process.env） */
  env?: NodeJS.ProcessEnv;
  /**
   * 项目库（pglite kind 的数据源查它）。未提供时 pglite 数据源不可用（明确报错，不静默回落 HTTP）。
   */
  projectDb?: ProjectDb;
  fetchImpl?: typeof fetch;
  /** IAM 只读目录（modu_iam.user / modu_iam.org 的取数源；不传则这两个资源不可用） */
  iam?: IamFileLoader;
  /** 项目表达式函数集（模型 computed 列求值用；缺省只用 MBEL 内置） */
  mbelFunctions?: MbelFunctions | null;
  /**
   * 外部 kind 表（contribution-face.md S2）：kind → 端点/能力（来自已启用清单的 contributes）。
   * 每应用一张表（多应用隔离）。没写 baseUrl 的外部 kind 数据源用清单端点兜底。
   */
  externalKinds?: ReadonlyMap<string, { kind: string; title?: string; endpoint: string; capabilities: string[] }>;
  /** 页面写成功后的观察者（P3 record automation）；失败不阻塞写 */
  onWrite?: (events: Array<{ resource: string; rowId: string; action: "created" | "updated" | "deleted"; values: Record<string, unknown>; actor: string }>) => Promise<void>;
}

export function loadDataSources(projectDir?: string): ProxyDataSource[] {
  if (!projectDir) return [];
  const file = path.join(projectDir, ".modu", "datasources.json");
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return Array.isArray(parsed) ? (parsed as ProxyDataSource[]) : [];
  } catch (error) {
    throw new Error(`数据源定义无法解析：${file} —— ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * modu 自己的控制键：既不是列名，也不该出现在上游 URL 里。
 * `count` = 总数口径（转发时换成标准 `Prefer` 头）；
 * `group` = 聚合分组顺序，只有本机项目库通道解释它（转给上游前单独摘掉，见 read）。
 */
const RESERVED_QUERY_KEYS = new Set(["actor", "pk", "count", "rel", "relorder", "flat"]);

/**
 * 乐观锁上行控制键（v2.11 ⑤）：`?expected_version=<行 version>`。
 * 它不是列名、不参与过滤——PATCH 通道本来就不走 compileWhere，但把它命名为
 * `expected_version`（列名里没人会这么叫）+ 只在写路径读取，就是为了不与过滤语法分叉。
 */
const EXPECTED_VERSION_QUERY_KEY = "expected_version";

/**
 * 写路径主键取值：客户端按 PostgREST 习惯发 `?id=eq.<id>`（proxyProvider 就是这么发的）。
 * 写定位是**按值**的，操作符前缀必须剥掉——否则 `where "id" = 'eq.x'` 永远不命中，
 * PATCH 变成「200 + 空行集」的静默假成功（这正是「后写者静默覆盖」的另一种形态：
 * 谁都覆盖不了，但每个人都收到「成功」）。uuid/编号都不以 `eq.` 开头，剥离无歧义。
 */
function writeIdValue(raw: string): string {
  return raw.startsWith("eq.") ? raw.slice(3) : raw;
}

/**
 * PostgREST 文本通道的范围渲染（server-runtime.md §3.1）——**唯一**的 IR→文本适配器。
 *
 * 消费方只有两类：① HTTP 上游转发（query 串）；② 本机项目库的关系子查询
 * （FlatJoin/RelationSort/RelationFilter 的 targetScope，pgliteQuery 的
 * relationSortExpr/compileWhere 再解析——那是 SQL 子查询里没法用 $n 参数占位
 * 的历史形态，解析失败 fail-closed）。主查询的范围条件不再走文本：
 * pgliteQuery.buildSelect/buildUpdate/buildDelete 直接吃 IR（scopeWhere）。
 *
 * constFalse：恒假用 `id=is.null`（主键永不为 NULL → 与列类型无关地为假）。
 * 旧实现写 `id=eq.__scope_never__`——魔法串在 uuid/integer 列上是**类型转换报错**
 * 而不是假条件（pgliteQuery compileWhere 注释里同一条教训），is.null 不依赖列类型。
 */
function scopeToPostgrest(conditions: ScopeCondition[]): string[] {
  const parts: string[] = [];
  for (const condition of conditions) {
    if (condition.kind === "orgIn") {
      parts.push(`${condition.field}=in.(${condition.values.map((value) => `"${value}"`).join(",")})`);
    } else if (condition.kind === "ownerEq") {
      parts.push(`${condition.field}=eq.${condition.value}`);
    } else if (condition.kind === "tenantEq") {
      parts.push(`${condition.field}=eq.${condition.value}`);
    }
    // constFalse → 空结果：恒假组合（主键 IS NULL 永假，与列类型无关）
    else if (condition.kind === "constFalse") {
      parts.push(`id=is.null`);
    }
  }
  return parts;
}

/** 项目库形态的范围条件：constFalse 不在这里表达（交给 impossible 标志 → SQL `false`） */
async function resolveMemberConditions(
  conditions: ScopeCondition[],
  db: ProjectDb | undefined,
): Promise<ScopeCondition[]> {
  const out: ScopeCondition[] = [];
  for (const condition of conditions) {
    if (condition.kind !== "memberOf") { out.push(condition); continue; }
    if (!db) { out.push({ kind: "constFalse" }); continue; }
    const ident = (value: string): string => {
      if (!/^[a-z_][a-z0-9_]*$/.test(value)) throw new ProxyError(500, `关系范围配置非法：${value}`);
      return `"${value}"`;
    };
    try {
      const result = await db.query<Record<string, unknown>>(
        `select ${ident(condition.fromField)} as member_key from ${ident("modu_app")}.${ident(condition.table)} where ${ident(condition.toField)} = $1`,
        [condition.value],
      );
      const values = [...new Set(result.rows.map((row) => String(row.member_key ?? "")).filter((value) => value !== ""))];
      out.push(values.length === 0 ? { kind: "constFalse" } : { kind: "orgIn", field: condition.field, values });
    } catch (error) {
      if (error instanceof ProxyError) throw error;
      // 关系表不存在/查询失败：失败闭合，绝不放成不限制
      out.push({ kind: "constFalse" });
    }
  }
  return out;
}

function maskValue(value: unknown, mask: { keepPrefix?: number; keepSuffix?: number; char?: string; preset?: "phone" | "amount" | "email" }): unknown {
  if (value === null || value === undefined) return value;
  const text = String(value);
  const preset = mask.preset;
  const prefix = mask.keepPrefix ?? (preset === "phone" ? 3 : preset === "amount" ? 1 : 1);
  const suffix = mask.keepSuffix ?? (preset === "phone" ? 4 : 0);
  const char = (mask.char ?? "*").slice(0, 1) || "*";
  if (text.length <= prefix + suffix) return char.repeat(Math.max(1, text.length));
  return `${text.slice(0, prefix)}${char.repeat(text.length - prefix - suffix)}${suffix > 0 ? text.slice(-suffix) : ""}`;
}

function applyFieldPoliciesForRows(authorizer: Authorizer, resource: string, actor: string, rows: unknown[]): unknown[] {
  /*
   * 隐藏列集合**每请求解析一次**：逐行调 `pruneFields` 会让授权判定次数随行数增长，
   * 而每次判定都要取一次当前快照（= 一次文件 stat）。改前实测一次 100 行 embed 读
   * 打了两千多次判定，读代价从 O(列) 变成 O(行×列)。
   */
  const hidden = authorizer.hiddenFieldsOf(resource, actor);
  const masks = authorizer.maskFieldsOf?.(resource, actor) ?? new Map();
  return rows.map((row) => {
    if (row === null || typeof row !== "object") return row;
    const out = row as Record<string, unknown>;
    if (hidden.size === 0 && masks.size === 0) return out;
    const pruned: Record<string, unknown> = { ...out };
    for (const field of hidden) delete pruned[field];
    for (const [field, mask] of masks) if (field in pruned) pruned[field] = maskValue(pruned[field], mask);
    return pruned;
  });
}

/**
 * 聚合解析的包装：SQL 层报 `QueryError`，而聚合语法是**调用方写错的请求**，
 * 必须是可操作的 400/422，不能穿透成 500。
 */
function parseAggregateWrapped(select: string | null, group: string | null): AggregatePlan | undefined {
  try {
    return parseAggregatePlan(select, group);
  } catch (error) {
    if (error instanceof QueryError) throw new ProxyError(400, `${error.code}：${error.message}`);
    throw error;
  }
}

/**
 * 计数口径的包装：`?count=` 的值只能是三个口径之一，写错就是 400。
 * 退回 exact = 替调用方付了它没同意的成本；退回不计数 = 分页悄悄失去总数。两个都不做。
 */
function countModeOf(value: string | null): CountMode | undefined {
  try {
    return parseCountMode(value ?? undefined);
  } catch (error) {
    if (error instanceof QueryError) throw new ProxyError(400, `${error.code}：${error.message}`);
    throw error;
  }
}

/** 请求起始行：refine 的 `range=[start,end]` 或 PostgREST 的 `offset=`；游标请求不知道（也不该知道）自己从第几行开始 → 星号 */
function startOf(query: URLSearchParams): number | "*" {
  /*
   * 键集分页没有「第几行」这个概念：它回答的是「接着这行走」。
   * 这里补一个 0 就是谎报位置（客户端会据此算出「第 1 页」，而它是第 7 页）。
   */
  if (query.get("cursor") !== null) return "*";
  const rawRange = query.get("range");
  if (rawRange) {
    try {
      const parsed = JSON.parse(rawRange) as unknown;
      if (Array.isArray(parsed) && Number.isInteger(Number(parsed[0]))) return Number(parsed[0]);
    } catch {
      /* 非法 range 由 SQL 层报错，这里不重复裁决 */
    }
  }
  return Number.parseInt(query.get("offset") ?? "0", 10) || 0;
}

/**
 * `Content-Range: <start>-<end>/<total>`（与 PostgREST 同形）。
 * 总数未知写星号——「不知道」在头里是可见的，不会被读成 0 行。
 * 一行都没返回时结束位也写星号：写成一个具体数字等于谎报「这里有一行」。
 * 游标请求的起止位都是星号（起止未知、总数照数）：数过总数，但没数过位置。
 */
function contentRangeOf(start: number | "*", rowCount: number, total: number | null | undefined): string {
  const unknownPosition = start === "*";
  const end = rowCount > 0 && !unknownPosition ? start + rowCount - 1 : "*";
  return `${unknownPosition ? "*" : start}-${end}/${total === undefined || total === null ? "*" : total}`;
}

/** 上游 Content-Range 的总数位；星号 = 上游估不出来 */
function parseContentRangeTotal(contentRange: string | null | undefined): number | null | undefined {
  if (!contentRange) return undefined;
  const separator = contentRange.lastIndexOf("/");
  if (separator < 0) return undefined;
  const raw = contentRange.slice(separator + 1).trim();
  if (raw === "*") return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * 一次读的出口形状。
 *
 * `nextCursor` 只在**自有项目库**通道出现：
 *  - 游标串 = 还能往后翻；
 *  - `null` = 服务端支持游标，但这一批到底了（界面把「下一页」置灰，而不是退回第一页）；
 *  - `undefined`（字段不在）= 这条通道不发游标（HTTP 上游仍用 range/offset）。
 */
interface ProxyReadResult {
  statusCode: number;
  rows?: unknown[];
  contentRange?: string;
  nextCursor?: string | null;
}

/**
 * PG 的「输入值装不进列」类错误 → 可操作的客户端错误。
 *
 * 为什么要映射：`22P02`（invalid_text_representation）的来源永远是**调用方给的值**
 * （过滤值、游标键值），它按参数交给 SQL，所以类型不合是 PG 在绑定阶段报的。
 * 让它冒出去会变成 500——调用方看到「服务端坏了」，实际是「这个值这个列装不下」。
 * 表名/列名一类的 42xxx **不**映射：那是我们的 SQL 生成本身出了问题，该以 500 暴露。
 */
function pgInputError(error: unknown): ProxyError | undefined {
  const code = (error as { code?: string } | null | undefined)?.code;
  if (code !== "22P02") return undefined;
  const message = error instanceof Error ? error.message : String(error);
  return new ProxyError(422, `VALUE_INVALID：输入值与列类型不合（值按参数传给 SQL，没有拼进语句文本）：${message}`);
}

// ---------------------------------------------------------------- embed（任务 D：关系读的服务端解析）

/**
 * embed 闸门（roadmap §4.3）。四条都**超限即 400 带原因**，不静默降级、不截断后继续：
 * 关系展开是 N+1 的放大器，「悄悄少返回几行」在财务/人事场景里等于错账。
 */
const EMBED_MAX_RELATIONS = 4;
const EMBED_MAX_FK_IDS = 1000;
const EMBED_MAX_MAIN_ROWS = 2000;

const EMBED_IDENT = /^[a-z_][a-z0-9_]{0,62}$/;

/** 一条关系展开请求：`department(name, title)` → 关系名 + 目标侧投影 */
interface EmbedHint {
  name: string;
  /**
   * 目标侧投影的两种形态**分开建模**，不让 `undefined` 兼职表达「全部列」和「没列」：
   *  - `columns`：`department(name)` 只要声明的列（外加拼回用的主键，取完再按需删）；
   *  - `all`：`department(*)` 要全部**可见**列——sub-read 不写 `select`，裁剪交给目标资源
   *    自己的字段策略出口（`applyFieldPoliciesForRows`）。自己展开成模型全列等于替目标
   *    宣布「这些列都给」，hidden 列就会借 `*` 这条路回来。
   */
  projection: { kind: "columns"; columns: string[] } | { kind: "all" };
}

interface ParsedSelect {
  /** 主表自己的投影列（embed 片段已摘掉；含 `*` 表示全列） */
  plain: string[];
  embeds: EmbedHint[];
}

/** 按顶层逗号切分（括号内部的逗号不算分隔） */
function splitOutsideParens(raw: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quoted = false;
  let current = "";
  for (const char of raw) {
    if (char === '"') quoted = !quoted;
    if (!quoted) {
      if (char === "(") depth += 1;
      if (char === ")" && depth > 0) depth -= 1;
      if (char === "," && depth === 0) {
        out.push(current);
        current = "";
        continue;
      }
    }
    current += char;
  }
  out.push(current);
  return out.map((item) => item.trim()).filter((item) => item !== "");
}

/**
 * 解析 `select` 里的关系展开请求。
 *
 * 只认 `关系(列...)` 这一种形态，且**深度=1**：内层再出现括号就是嵌套 embed，直接拒。
 * 深度不限会让一条请求展开成一棵树，授权与范围判定要在每一层重做——那是把
 * 「谁有权看这行」的判断散进递归里，正是最容易漏检查的地方。
 */
function parseEmbedSelect(select: string | null): ParsedSelect {
  const plain: string[] = [];
  const embeds: EmbedHint[] = [];
  if (!select || select.trim() === "" || select.trim() === "*") {
    return { plain: select && select.trim() !== "" ? [select.trim()] : [], embeds };
  }
  for (const item of splitOutsideParens(select)) {
    const open = item.indexOf("(");
    if (open < 0) {
      plain.push(item);
      continue;
    }
    if (!item.endsWith(")")) throw new ProxyError(400, `EMBED_FORM：embed 片段括号不配对：${item}`);
    const name = item.slice(0, open);
    const inner = item.slice(open + 1, -1).trim();
    if (!EMBED_IDENT.test(name)) throw new ProxyError(400, `EMBED_FORM：关系名非法：${name}`);
    if (inner === "") throw new ProxyError(400, `EMBED_FORM：${name}() 为空——请写 ${name}(列名) 或 ${name}(*)`);
    if (inner.includes("(") || inner.includes(")")) {
      throw new ProxyError(400, `EMBED_DEPTH：embed 只支持一层（${item}）。二级关系请由页面分两次请求。`);
    }
    const columns = inner.split(",").map((column) => column.trim()).filter((column) => column !== "");
    for (const column of columns) {
      if (column !== "*" && !EMBED_IDENT.test(column)) throw new ProxyError(400, `EMBED_FORM：embed 列名非法：${column}`);
    }
    /*
     * `*` 与具体列并列时拒，而不是把 `*` 丢掉。丢掉的后果是「我请求了所有可见列」被
     * 悄悄改写成「我只请求了这几列」——调用方拿到的对象少几列，而少掉的依据是一次解析歧义。
     */
    if (columns.includes("*") && columns.length > 1) {
      throw new ProxyError(400, `EMBED_FORM：${name}(*) 表示全部可见列，不能再并列具体列（${item}）——要全部写 ${name}(*)，要指定列请去掉 *`);
    }
    embeds.push({ name, projection: columns.includes("*") ? { kind: "all" } : { kind: "columns", columns } });
  }
  return { plain, embeds };
}

/** PostgREST `in.()` 值集合的构造端（与 pgliteQuery 的解析端互为逆；引号按 PostgREST 规则翻倍转义） */
function postgrestInList(values: unknown[]): string {
  const quoted = values.map((value) => `"${String(value).replace(/"/g, '""')}"`);
  return `in.(${quoted.join(",")})`;
}

/** 被拒绝的关系按原因分组记在行上——「问了但不给」与「没问」「没关联」是三态里的不同状态 */
type EmbedDenyKind = "__permission_denied" | "__scope_denied" | "__fk_missing";

/** 关系展开请求 + 落到模型声明上的取数坐标 */
interface ResolvedEmbed extends EmbedHint {
  /** fk = 主表外键；m2m = 经过连接表的多对多 */
  type: "fk" | "m2m";
  /** 主表上的连接键列（FK 的列 / M2M 的 fromColumn；未显式请求则不回传） */
  fkColumn: string;
  /** 目标资源名（权限码与 ACL 都按它判），沿用主资源的书写方式 */
  targetResource: string;
  /** 目标侧被引用的列（拼回的键） */
  targetPk: string;
  /** M2M：连接表物理名与固定两列 */
  linkTable?: string;
  linkFromColumn?: string;
  linkToColumn?: string;
}

/** 目标资源名跟着主资源的写法走：`proj:modu_app.a` → `proj:modu_app.b`，`modu_app.a` → `modu_app.b`，裸名 → 裸表名 */
function qualifyLike(resource: string, schema: string, table: string): string {
  if (resource.includes(":")) return `${resource.slice(0, resource.indexOf(":"))}:${schema}.${table}`;
  if (resource.includes(".")) return `${schema}.${table}`;
  return table;
}

function markDenied(row: Record<string, unknown>, kind: EmbedDenyKind, relation: string): void {
  const existing = row[kind];
  const list = Array.isArray(existing) ? (existing as string[]) : [];
  if (!list.includes(relation)) row[kind] = [...list, relation];
}

/** 数据源健康态（P1）：`ok` 可用 / `degraded` 可达但有配置或上游问题 / `down` 连不上 / `unknown` 未探测 */
const IAM_RESERVED_QUERY_KEYS = new Set(["range", "count", "order", "select", "cursor", "limit", "expected_version"]);

/** IAM 目录过滤：只支持安全子集；未知算子明确 400，不静默等值。 */
function iamFilterMatches(raw: unknown, term: string): boolean {
  const value = raw === null || raw === undefined ? "" : String(raw);
  const dot = term.indexOf(".");
  if (dot <= 0) return value === term;
  const op = term.slice(0, dot);
  const operand = term.slice(dot + 1);
  const numeric = Number(value);
  const operandNumber = Number(operand);
  switch (op) {
    case "eq":
      return value === operand;
    case "neq":
      return value !== operand;
    case "gt":
      return Number.isFinite(numeric) && Number.isFinite(operandNumber) ? numeric > operandNumber : value > operand;
    case "gte":
      return Number.isFinite(numeric) && Number.isFinite(operandNumber) ? numeric >= operandNumber : value >= operand;
    case "lt":
      return Number.isFinite(numeric) && Number.isFinite(operandNumber) ? numeric < operandNumber : value < operand;
    case "lte":
      return Number.isFinite(numeric) && Number.isFinite(operandNumber) ? numeric <= operandNumber : value <= operand;
    case "in": {
      const inner = operand.startsWith("(") && operand.endsWith(")") ? operand.slice(1, -1) : operand;
      return inner.split(",").map((item) => item.trim().replace(/^"|"$/g, "")).includes(value);
    }
    case "ilike":
    case "like": {
      const pattern = `^${operand.split("%").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`;
      return new RegExp(pattern, op === "ilike" ? "i" : "").test(value);
    }
    default:
      throw new ProxyError(400, `IAM 目录不支持的过滤算子：${op}（支持 eq/neq/gt/gte/lt/lte/in/ilike/like）`);
  }
}

export interface DataSourceHealth {
  id: string;
  kind: string;
  status: "ok" | "degraded" | "down" | "unknown";
  checkedAt: string | null;
  durationMs: number | null;
  detail: string;
}

export class DataProxy {
  private readonly deps: DataProxyDeps;
  private readonly sources: Map<string, ProxyDataSource>;
  private readonly fetchImpl: typeof fetch;
  /**
   * 凭据后端（S.secrets P2）：数据源 `tokenRef` 与集成 tokenRef **同一套解析语义**
   * （env 默认零变化 / file / http KMS 兼容 + TTL 缓存）。
   *
   * 按实例（= 按应用 env）建一次：缓存不能跨应用共享（多应用进程里 A 的凭据不能被 B 命中）。
   * env 对象本身仍是**活引用**（env 后端每次解析现读），只有后端选择/TTL 在构造时快照。
   */
  private readonly secrets: SecretStore;
  private writeObserver?: DataProxyDeps["onWrite"];

  constructor(deps: DataProxyDeps) {
    this.deps = deps;
    this.sources = new Map(
      loadDataSources(deps.projectDir).map((item) => {
        const endpoint = deps.externalKinds?.get(item.kind)?.endpoint;
        // 外部 kind：端点来自清单 contributes（数据源条目可覆盖 baseUrl，便于本地联调）
        const enriched = endpoint && !item.baseUrl ? { ...item, baseUrl: endpoint } : item;
        return [item.id, enriched] as const;
      }),
    );
    // IAM 目录是平台自有只读资源，不是 datasources.json 的接入源：注入了 loader 才挂出来。
    if (deps.iam && !this.sources.has("modu_iam")) {
      this.sources.set("modu_iam", { id: "modu_iam", kind: "iam", label: "IAM 目录", readOnly: true, writable: false });
    }
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.secrets = createSecretStore(deps.env ?? process.env);
    this.writeObserver = deps.onWrite;
  }

  /** 装配期后注入记录事件观察者（CommandService 构造完成后才能拿到 automation 运行器） */
  setWriteObserver(observer: NonNullable<DataProxyDeps["onWrite"]>): void {
    this.writeObserver = observer;
  }

  describe(): Array<{ id: string; kind: string; readOnly?: boolean; writable?: boolean; timeoutMs: number; health: string }> {
    return [...this.sources.values()].map((source) => ({
      id: source.id,
      kind: source.kind,
      readOnly: source.readOnly,
      writable: source.writable,
      timeoutMs: this.timeoutOf(source),
      health: this.healthOf(source.id)?.status ?? "unknown",
    }));
  }

  /** 该数据源的生效超时（条目 → env → 缺省 15s；非法值回落缺省，不静默变 0） */
  private timeoutOf(source: ProxyDataSource): number {
    const raw = source.timeoutMs ?? Number((this.deps.env ?? process.env).MODU_DS_TIMEOUT_MS);
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 15_000;
  }

  // ---- 健康检查（D.datasources，P1）----

  /** 最近一次探测结果（内存，不落库：健康是**当前态**，不是历史事实） */
  private readonly health = new Map<string, DataSourceHealth>();

  healthOf(dsId: string): DataSourceHealth | undefined {
    return this.health.get(dsId);
  }

  /** 全部数据源的健康快照（/health 与运维接口用） */
  healthSnapshot(): Record<string, DataSourceHealth> {
    const out: Record<string, DataSourceHealth> = {};
    for (const source of this.sources.values()) {
      out[source.id] = this.health.get(source.id) ?? {
        id: source.id,
        kind: source.kind,
        status: "unknown",
        checkedAt: null,
        durationMs: null,
        detail: "未探测（调 GET /api/datasources/health 触发）",
      };
    }
    return out;
  }

  /**
   * 探测一个数据源是否可用。
   *
   * 三类 kind 的探测方式**必须是真请求**（配置写对不等于连得上）：
   *   - `pglite`：在本机项目库上跑 `select 1`；
   *   - `postgrest` / `rest` / `proxy`（有 baseUrl）：GET `baseUrl`（PostgREST 的根返回 OpenAPI，任意 2xx/401 都说明**可达**）；
   *   - `mock` / `jsondir` 等纯本地 kind：直接 ok（没有远端可探）。
   *
   * 语义：**可达即健康**。401/403 说明网络与端点没问题、只是令牌不对——
   * 那是配置问题，不是「数据源挂了」，因此单独标 `degraded` 并写明原因。
   */
  async checkHealth(dsId?: string): Promise<Record<string, DataSourceHealth>> {
    const targets = dsId ? [this.requireSource(dsId)] : [...this.sources.values()];
    for (const source of targets) {
      const startedAt = Date.now();
      const timeoutMs = this.timeoutOf(source);
      const record = (status: DataSourceHealth["status"], detail: string): void => {
        this.health.set(source.id, {
          id: source.id,
          kind: source.kind,
          status,
          checkedAt: new Date().toISOString(),
          durationMs: Date.now() - startedAt,
          detail,
        });
      };

      if (source.kind === "mock" || source.kind === "jsondir" || source.kind === "inline" || source.kind === "iam") {
        record("ok", "本地数据源（无远端可探）");
        continue;
      }
      if (this.isProjectDbSource(source)) {
        const db = this.deps.projectDb;
        if (!db) {
          record("down", "项目库未装配（pglite 数据源不可用）");
          continue;
        }
        try {
          await db.query("select 1");
          record("ok", "项目库可用");
        } catch (error) {
          record("down", `项目库不可用：${error instanceof Error ? error.message : String(error)}`);
        }
        continue;
      }
      if (!source.baseUrl) {
        record("down", "缺少 baseUrl（且不是本机项目库形态）");
        continue;
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await this.fetchImpl(source.baseUrl, { method: "GET", signal: controller.signal });
        // 可达即健康：401/403 是凭据/授权问题，端点本身活着
        if (response.status === 401 || response.status === 403) record("degraded", `可达但凭据被拒（HTTP ${response.status}）`);
        else if (response.status >= 500) record("degraded", `可达但上游报错（HTTP ${response.status}）`);
        else record("ok", `HTTP ${response.status}`);
      } catch (error) {
        const aborted = error instanceof Error && error.name === "AbortError";
        record("down", aborted ? `探测超时（>${timeoutMs}ms）` : `连接失败：${error instanceof Error ? error.message : String(error)}`);
      } finally {
        clearTimeout(timer);
      }
    }
    return this.healthSnapshot();
  }

  /** 是否为「外部 kind」数据源（contributes 登记：进程外端点，只读 HTTP 上游） */
  private isExternalKindSource(source: ProxyDataSource): boolean {
    return Boolean(this.deps.externalKinds?.has(source.kind));
  }

  private requireSource(dsId: string): ProxyDataSource {
    const source = this.sources.get(dsId);
    if (!source) throw new ProxyError(404, `数据源不存在：${dsId}`);
    /*
     * 两种写法都表示「查服务端项目库」：
     *  - `kind: "pglite"`：显式声明；
     *  - `kind: "proxy"`：前端用它表达「经 /api/data 走服务端」。服务端既然已经没有
     *    浏览器副本这个概念，收到 proxy 就按本机项目库处理（没有 baseUrl 可转发）。
     * 带 baseUrl 的 proxy 仍按 HTTP 转发（兼容旧配置）。
     */
    if (source.kind === "pglite" || (source.kind === "proxy" && !source.baseUrl)) return source;
    // F2-1：Pro 进程内宿主接管的 datasource（connector 引用）不要求内置 kind / baseUrl，
    // 传输由宿主负责；权限/范围/字段/审计仍在本文件。
    if (this.hostHandles(source)) return source;
    if (source.connector && currentRuntimeHost()?.datasource) {
      // 宿主在场却没接管：license 未授该 kind / manifest 缺失 / kind 未实现——给可操作的错误，
      // 而不是误导性的「缺少 baseUrl」。
      throw new ProxyError(
        403,
        `数据源 ${dsId} 的 connector=${source.connector} 未由运行时宿主接管（检查 license datasource.<kind>、.modu/connectors/${source.connector}.json 或 MODU_RUNTIME_HOST）`,
      );
    }
    // kind 判定先于 baseUrl：停用外部 kind 后要报「kind 不在外部表」，而不是「缺 baseUrl」
    if (source.kind !== "postgrest" && source.kind !== "rest" && source.kind !== "proxy" && !this.isExternalKindSource(source)) {
      throw new ProxyError(
        400,
        this.deps.externalKinds?.size
          ? `数据源 ${dsId} 的 kind=${source.kind} 不在已注册的外部 kind 表里（已注册：${[...this.deps.externalKinds.keys()].join(" / ")}）——检查启用清单的 contributes 或 datasources.json 的 kind`
          : `数据源 ${dsId} 的 kind=${source.kind} 暂不支持代理（仅 postgrest/rest/proxy/pglite，或清单 contributes 登记的外部 kind）`,
      );
    }
    if (!source.baseUrl) throw new ProxyError(404, `数据源 ${dsId} 缺少 baseUrl`);
    return source;
  }

  /** 是否走本机项目库（kind=pglite，或无 baseUrl 的 proxy） */
  private isProjectDbSource(source: ProxyDataSource): boolean {
    return source.kind === "pglite" || (source.kind === "proxy" && !source.baseUrl);
  }

  /**
   * 通道能力表（铁律 9 的落点）：「转发前拒」的 gate **只问能力，不各自嗅探 kind**。
   *
   * 今天五项能力与 isProjectDbSource 同值（全部是本机项目库通道：pglite / 无 baseUrl 的
   * proxy）；收成命名能力表的意义是——将来出现「支持聚合的 PostgREST fork」或第二种
   * SQL 系 kind 时，分化点只在这一处，而不是人肉找齐散在 read()/write()/plan* 的
   * 7 个 if（cursor / 聚合 / 关系子查询 / CAS 这些 gate 当初就是这么长出来的）。
   * 「group= 转发前摘除」「embed 只在本机解析」这类**通道分派**（改语义不改能力）
   * 仍直接用 isProjectDbSource，不混进这张表。
   */
  private caps(source: ProxyDataSource): Record<ChannelCapability, boolean> {
    if (this.isExternalKindSource(source)) {
      return { cursor: false, aggregate: false, countEstimate: false, relationJoin: false, cas: false };
    }
    const projectDb = this.isProjectDbSource(source);
    return { cursor: projectDb, aggregate: projectDb, countEstimate: projectDb, relationJoin: projectDb, cas: projectDb };
  }

  /** 宿主看到的 datasource 切片（不把 base 内部字段漏出去）。 */
  private hostRef(source: ProxyDataSource): RuntimeDataSourceRef {
    return {
      id: source.id,
      kind: source.kind,
      ...(source.label === undefined ? {} : { label: source.label }),
      ...(source.baseUrl === undefined ? {} : { baseUrl: source.baseUrl }),
      ...(source.readOnly === undefined ? {} : { readOnly: source.readOnly }),
      ...(source.writable === undefined ? {} : { writable: source.writable }),
      ...(source.connector === undefined ? {} : { connector: source.connector }),
      ...(source.timeoutMs === undefined ? {} : { timeoutMs: source.timeoutMs }),
    };
  }

  /** 是否由进程内宿主实现该 datasource 的传输（双跑开关在 runtimeHost.ts）。 */
  private hostHandles(source: ProxyDataSource): boolean {
    const host = currentRuntimeHost();
    if (!host?.datasource) return false;
    try {
      return host.datasource.handles(this.hostRef(source), { projectDir: this.deps.projectDir });
    } catch {
      return false;
    }
  }

  /** 宿主的传输分支：与 HTTP 转发同一套超时/错误映射/行解析，只是不出去网。 */
  private async forwardViaHost(
    source: ProxyDataSource,
    resource: string,
    method: string,
    query: string,
    body: unknown,
    headers: Record<string, string>,
  ): Promise<ProxyReadResult> {
    const host = currentRuntimeHost();
    if (!host?.datasource) throw new ProxyError(503, `数据源 ${source.id} 的运行时宿主不可用`);
    const timeoutMs = this.timeoutOf(source);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await host.datasource.request({
        dataSource: this.hostRef(source),
        projectDir: this.deps.projectDir,
        method,
        resource,
        query,
        body,
        headers,
        timeoutMs,
        signal: controller.signal,
      });
      let rows: unknown[] | undefined;
      try {
        const parsed = JSON.parse(response.body);
        rows = Array.isArray(parsed) ? parsed : undefined;
      } catch {
        /* 非 JSON 原样不计行 */
      }
      return { statusCode: response.status, rows, contentRange: response.headers?.["content-range"] };
    } catch (error) {
      if (error instanceof ProxyError) throw error;
      const aborted = error instanceof Error && error.name === "AbortError";
      throw new ProxyError(aborted ? 504 : 502, aborted
        ? `数据源 ${source.id} 请求超时（>${timeoutMs}ms）`
        : `数据源 ${source.id} 运行时宿主失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * pglite kind：直查/直写服务端项目库（与命令写入同源，页面读到的就是命令写进去的）。
   *
   * `scope` 是数据范围 IR（铁律 7）——**读写两条路都下推**：GET 进 buildSelect 的 WHERE，
   * PATCH/DELETE 进 buildUpdate/buildDelete 的 WHERE（0 行命中 → 404 ROW_NOT_FOUND，
   * 与 casUpdate 的语义一致：不在 = 目标不存在，写失败闭合，绝不静默假装成功）。
   * `softDelete`（模型声明 softDelete）是服务端注入的读写语义，走 extraConditions。
   */
  private async queryProjectDb(
    source: ProxyDataSource,
    resource: string,
    method: "GET" | "POST" | "PATCH" | "DELETE",
    userQuery: URLSearchParams,
    body: Record<string, unknown> | undefined,
    scope: ScopeCondition[],
    softDelete: boolean,
    relationFilters: RelationFilter[] = [],
    relationSorts: RelationSort[] = [],
    flatJoins: FlatJoin[] = [],
  ): Promise<ProxyReadResult> {
    const db = this.deps.projectDb;
    if (!db) {
      throw new ProxyError(503, `数据源 ${source.id} 是 pglite，但服务端未打开项目库（缺 .modu/models.json 或迁移失败）`);
    }
    const extraConditions = softDelete ? ["deleted_at=is.null"] : [];
    try {
      // parseResource 在 try 内：资源名非法要变成 422（可操作的客户端错误），不是 500
      const ref: TableRef = parseResource(resource, source.schemas?.[0] ?? "modu_app");
      if (method === "GET") {
        const built = buildSelect(ref, userQuery, { extraConditions, scope, maxRows: source.maxRows, relationFilters, relationSorts, flatJoins });
        const result = await db.query<Record<string, unknown>>(built.sql, built.params);
        /*
         * 下一页游标要在**改名前**的原始行上取：聚合的分组列此刻还叫 `__g0`，
         * 出口处才会变成声明式键。吃满一页才发游标（没吃满就是最后一批）。
         */
        const nextCursor = nextCursorOf(built, result.rows);
        /*
         * 聚合的 SQL 内部别名是 `__g0` / `__a0`（位置名，避免与真实列撞车），
         * 但位置名不能回传给界面：列顺序一改，「第 0 个聚合」就换成另一个数了。
         * 所以在出口处一次性命名为声明式键（`dept` / `amount_sum`），
         * 「页面读什么 = 声明要什么」到这一步才算闭合。
         */
        const plan = built.aggregate;
        const rows = plan
          ? result.rows.map((row) => {
              const out: Record<string, unknown> = {};
              plan.outKeys.forEach((key, index) => {
                out[key] = row[index < plan.groups.length ? `__g${index}` : `__a${index - plan.groups.length}`];
              });
              return out;
            })
          : result.rows;
        return { statusCode: 200, rows, nextCursor };
      }
      if (method === "POST") {
        // 乐观锁列是引擎管理列：新建行不接受调用方指定的起始版本（声明了乐观锁的表）
        let payload = body ?? {};
        if (this.isOptimisticLockTable(ref) && MODEL_VERSION_COLUMN.name in payload) {
          payload = { ...payload };
          delete payload[MODEL_VERSION_COLUMN.name];
        }
        const built = buildInsert(ref, payload);
        const result = await db.query<Record<string, unknown>>(built.sql, built.params);
        return { statusCode: 201, rows: result.rows };
      }
      const rawId = userQuery.get("id");
      const id = rawId !== null ? writeIdValue(rawId) : (body?.id !== undefined ? String(body.id) : "");
      if (!id) throw new ProxyError(422, `${method} 缺少目标 id（?id= 或 body.id）`);
      if (method === "PATCH") {
        const expectedRaw = userQuery.get(EXPECTED_VERSION_QUERY_KEY);
        if (this.isOptimisticLockTable(ref)) {
          return await this.casUpdate(db, ref, id, body ?? {}, expectedRaw, scope);
        }
        if (expectedRaw !== null) {
          throw new ProxyError(422, `CAS_NOT_DECLARED：${ref.schema}.${ref.table} 的模型未声明 optimisticLock，不支持按版本号写（expected_version）——要开启请在 .modu/models.json 声明后重新迁移`);
        }
        const built = buildUpdate(ref, id, body ?? {}, { scope });
        const result = await db.query<Record<string, unknown>>(built.sql, built.params);
        // 范围外的行（或 id 不存在）→ 0 行命中 = 目标不存在（404），不是 200 空行的静默假成功
        if (result.rows.length === 0) throw new ProxyError(404, "ROW_NOT_FOUND：更新未命中任何行（id 不存在，或该行在当前用户的数据范围之外）");
        return { statusCode: 200, rows: result.rows };
      }
      const built = buildDelete(ref, id, { scope });
      const result = await db.query<Record<string, unknown>>(built.sql, built.params);
      if (result.rows.length === 0) throw new ProxyError(404, "ROW_NOT_FOUND：删除未命中任何行（id 不存在，或该行在当前用户的数据范围之外）");
      return { statusCode: 200, rows: result.rows };
    } catch (error) {
      if (error instanceof QueryError) throw new ProxyError(422, `${error.code}：${error.message}`);
      throw pgInputError(error) ?? error;
    }
  }

  /**
   * 项目库的总数（`?count=` 的三种口径）。
   *
   * 与主查询**同一份 WHERE**（compileWhere 共用），所以「总数」和「这批行」是同一个
   * 权限上下文里的数——范围条件不会只作用于取行、不作用于计数（那会让分页以为自己还有 9 页）。
   */
  private async countProjectDb(
    ref: TableRef,
    query: URLSearchParams,
    scope: ScopeCondition[],
    softDelete: boolean,
    mode: CountMode,
    relationFilters: RelationFilter[] = [],
  ): Promise<number | null> {
    const db = this.deps.projectDb;
    if (!db) throw new ProxyError(503, "服务端未打开项目库，无法计数");
    const extraConditions = softDelete ? ["deleted_at=is.null"] : [];
    try {
      const plan = parseAggregatePlan(query.get("select"), query.get("group"));
      /*
       * 整表聚合（`select=amount(sum)`，没有分组）恒等于**一行**：这一行的总数是「1 个合计」，
       * 不是底层的 1000 行。拿主表行数当总数会让分页以为还有 999 页要翻。
       */
      if (plan && plan.groups.length === 0) return 1;
      if (mode !== "exact") {
        /*
         * planned/estimated = `pg_class.reltuples`：与外部通道 estimateRows 同一个数。
         * 未 analyze 的表是 -1，那是「还不知道」，不是「0 行」——返回 null 让头里写星号。
         */
        const built = buildRelTuples(ref);
        const result = await db.query<Record<string, unknown>>(built.sql, built.params);
        const raw = result.rows[0]?.count;
        const value = typeof raw === "number" ? raw : Number(raw);
        if (!Number.isFinite(value) || value < 0) return null;
        return Math.round(value);
      }
      const built = buildCount(ref, query, { extraConditions, scope, relationFilters });
      const result = await db.query<Record<string, unknown>>(built.sql, built.params);
      const raw = result.rows[0]?.["count(*)"] ?? result.rows[0]?.count;
      const value = typeof raw === "number" ? raw : Number(raw);
      if (!Number.isFinite(value)) throw new ProxyError(500, "count 结果不是数字（SQL 形态变了，请检查 buildCount）");
      return value;
    } catch (error) {
      if (error instanceof QueryError) throw new ProxyError(422, `${error.code}：${error.message}`);
      throw pgInputError(error) ?? error;
    }
  }

  private async forward(
    source: ProxyDataSource,
    resource: string,
    method: string,
    query: string,
    body?: unknown,
    countMode?: CountMode,
  ): Promise<ProxyReadResult> {
    const headers: Record<string, string> = { accept: "application/json" };
    /*
     * 对外部 PostgREST 上游，总数口径回到行业标准写法 `Prefer: count=`。
     * 上游回什么我们就转什么（`content-range`）：**没有数过就不冒充数过**，
     * 上游没给总数时这里保持 undefined，由 read() 在 Content-Range 的总数位写星号。
     */
    if (countMode) headers.prefer = `count=${countMode}`;
    if (source.tokenRef) {
      /*
       * 凭据解析统一走 secretStore（S.secrets P2）：默认 env 后端行为与错误信息**逐字不变**
       * （`凭据引用 X 未在服务端环境解析` 被运维脚本/门禁按原文匹配）；file/http 后端失败时
       * 带上结构化错误码与 ref 名——绝不把凭据值或后端地址写进错误。
       */
      const resolved = await this.secrets.resolve(source.tokenRef);
      if (!resolved.ok) {
        const envMissing = resolved.error.code === "SECRET_UNAVAILABLE" && resolved.error.backend === "env";
        throw new ProxyError(
          500,
          envMissing
            ? `凭据引用 ${source.tokenRef} 未在服务端环境解析`
            : `凭据引用 ${source.tokenRef} 解析失败：${resolved.error.message}`,
        );
      }
      headers.authorization = `Bearer ${resolved.value}`;
    }
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      headers.prefer = "return=representation";
    }
    // F2-1：宿主接管的 datasource 把最后一段 HTTP 转发换成进程内 handler（同一套 headers/超时）。
    if (this.hostHandles(source)) {
      return this.forwardViaHost(source, resource, method, query, body, headers);
    }
    const url = `${(source.baseUrl as string).replace(/\/$/, "")}/${resource}${query ? `?${query}` : ""}`;
    /*
     * 统一超时（D.datasources，P1）：没有超时的出网请求会永远挂着——
     * 一个慢数据源能把并发位占满，表现成「整个服务卡住」且日志里什么都看不到。
     * 超时可被条目 `timeoutMs` 或 env `MODU_DS_TIMEOUT_MS` 覆盖。
     */
    const timeoutMs = this.timeoutOf(source);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      const aborted = error instanceof Error && error.name === "AbortError";
      throw new ProxyError(aborted ? 504 : 502, aborted
        ? `数据源 ${source.id} 请求超时（>${timeoutMs}ms）`
        : `数据源 ${source.id} 请求失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      clearTimeout(timer);
    }
    const text = await response.text();
    let rows: unknown[] | undefined;
    try {
      const parsed = JSON.parse(text);
      rows = Array.isArray(parsed) ? parsed : undefined;
    } catch {
      /* 非 JSON 原样不计行 */
    }
    return { statusCode: response.status, rows, contentRange: response.headers.get("content-range") ?? undefined };
  }

  /**
   * IAM 只读目录：`modu_iam.user` / `modu_iam.org`。
   *
   * 为什么走数据代理而不是新端点：页面/命令/Picker 已有 `resource.list` 通道，
   * 数据源只多一个合成 id `iam`，不新增第二套取数协议。边界：
   *  - 只读（GET）；写 IAM 仍走 `modu admin iam set` / 管理端点；
   *  - 字段白名单：只回 id/username/nickname/orgId/status 等可展示字段，
   *    email/mobile/phone/passwordHash 一律不进响应；
   *  - 权限码固定 `modu.iam.user.read` / `modu.iam.org.read`（项目 IAM 授权后可见）；
   *  - 过滤只支持安全子集（eq/neq/gt/gte/lt/lte/in/ilike/like），未知算子 400。
   */
  private async readIam(actor: string, resource: string, userQuery: URLSearchParams): Promise<ProxyReadResult> {
    const isUser = resource === "modu_iam.user";
    const isOrg = resource === "modu_iam.org";
    const permission = isUser ? "modu.iam.user.read" : isOrg ? "modu.iam.org.read" : "";
    try {
      if (!permission) throw new ProxyError(404, `未知 IAM 资源：${resource}（支持 modu_iam.user / modu_iam.org）`);
      if (!this.deps.iam) throw new ProxyError(503, "IAM 目录未装配（服务端未注入 iam loader）");
      if (!(await this.deps.authorizer.allow(permission, actor))) throw new ProxyError(403, `缺少权限码：${permission}`);
      const snapshot = this.deps.iam.current();
      const file = snapshot.extended;
      if (!file) throw new ProxyError(503, "IAM 授权文件不存在或不可读，目录暂时不可用");

      let rows: Array<Record<string, unknown>> = isUser
        ? file.users.map((user) => ({
            id: user.id,
            username: user.username,
            nickname: user.nickname,
            orgId: user.orgId ?? null,
            status: user.status,
          }))
        : file.orgs.map((org) => ({
            id: org.id,
            parentId: org.parentId ?? null,
            code: org.code,
            name: org.name,
            orgType: org.orgType,
            path: org.path,
            sort: org.sort,
            status: org.status,
          }));

      rows = rows.filter((row) => {
        for (const [field, raw] of userQuery.entries()) {
          if (IAM_RESERVED_QUERY_KEYS.has(field)) continue;
          if (!(field in row)) return false;
          if (!iamFilterMatches(row[field], raw)) return false;
        }
        return true;
      });

      const order = userQuery.get("order");
      if (order) {
        const [field, direction] = order.split(/[:.]/);
        if (field && field in (rows[0] ?? {})) {
          const sign = direction === "desc" ? -1 : 1;
          rows.sort((left, right) => sign * String(left[field] ?? "").localeCompare(String(right[field] ?? "")));
        }
      }

      const total = rows.length;
      const range = userQuery.get("range");
      let start = 0;
      let end = total - 1;
      if (range) {
        try {
          const parsed = JSON.parse(range) as unknown;
          if (Array.isArray(parsed) && parsed.length === 2 && parsed.every((item) => Number.isInteger(item))) {
            start = Math.max(0, Number(parsed[0]));
            end = Math.min(total - 1, Number(parsed[1]));
          }
        } catch {
          throw new ProxyError(400, `range 必须是 [start,end]：${range}`);
        }
      }
      const page = total === 0 ? [] : rows.slice(start, end + 1);
      await this.deps.store.writeDataAccessLog({ actor, action: "read", dsId: "modu_iam", resource, allowed: true, statusCode: 200 });
      return {
        statusCode: 200,
        rows: page,
        contentRange: `${total === 0 ? 0 : start}-${total === 0 ? 0 : Math.max(start, end)}/${total}`,
      };
    } catch (error) {
      const statusCode = error instanceof ProxyError ? error.statusCode : 500;
      await this.deps.store.writeDataAccessLog({
        actor,
        action: "read",
        dsId: "modu_iam",
        resource,
        allowed: false,
        statusCode,
        reason: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  /** 读：权限 → ACL → 范围下推 → 凭据 → 裁剪 → 日志 */
  async read(
    actor: string,
    dsId: string,
    resource: string,
    userQuery: URLSearchParams,
  ): Promise<ProxyReadResult> {
    if (dsId === "modu_iam") return this.readIam(actor, resource, userQuery);
    /*
     * `filter=` 不是过滤参数（approval G11）：它在 RESERVED 名单里是历史遗留的保留键，
     * 过滤语法是「列名=eq.值」。旧实现把它静默忽略 → 请求者以为过滤了、拿回的是全表
     * （读的克制被静默破坏）。这里显式报错，把正确语法说出口。
     */
    if (userQuery.has("filter")) {
      throw new ProxyError(400, "filter= 不是过滤参数（历史保留键，静默忽略会返回全表）：过滤请用列名直接作查询键，如 ?code=eq.PR-2800（算子 eq/neq/gt/gte/lt/lte/in/contains/startsWith）");
    }
    // 动作名取自 core 的 RESOURCE_ACTIONS（矩阵与网关同一份词表，见 iam/model.ts）
    const permission = resourcePermission(resource, "read");
    try {
      const source = this.requireSource(dsId);
      if (!(await this.deps.authorizer.allow(permission, actor))) {
        throw new ProxyError(403, `缺少权限码：${permission}`);
      }
      if (!this.deps.authorizer.resourceAllowed(resource, actor)) {
        throw new ProxyError(403, `资源 ACL 拒绝：${resource}`);
      }
      // 数据范围下推：服务端条件下推是唯一路线（铁律 7）
      const conditions = await resolveMemberConditions(
        this.deps.authorizer.scopeConditions(permission, actor, { tenantId: this.deps.tenantId }),
        this.deps.projectDb,
      );
      /*
       * embed 只在**本机项目库**形态下由服务端解析。HTTP 上游（postgrest/rest）的关系展开
       * 是上游自己的语义（我们只是转发），服务端不替它展开、也不替它判定——否则会出现
       * 「服务端按 modu 的权限模型判过一次、上游又按它自己的规则判一次」两套真相。
       */
      const isProjectDb = this.isProjectDbSource(source);
      const caps = this.caps(source);
      /*
       * 键集分页是**自有项目库**的能力。外部上游（PostgREST/rest）不认识 `cursor`，
       * 会把它当成「一个叫 cursor 的列等于这串 base64」去过滤，报一个和分页无关的 400。
       * 与其让上游误解，不如在这里拒绝并说清替代路径（外部通道仍用 range/offset）。
       */
      if (!caps.cursor && userQuery.get("cursor") !== null) {
        throw new ProxyError(422, "CURSOR_UNSUPPORTED_UPSTREAM：cursor（键集分页）只在本机项目库通道实现，HTTP 上游请用 range/offset 翻页");
      }
      /*
       * 聚合形态（`列(sum)` 与 `(group)`）同样只有自有库通道实现，判法与 cursor 一致：
       * **在转发前拒**，而不是把 modu 的语法丢给上游自生自灭。真上游收到这句会把它读成
       * **关系展开**（embed）：PostgREST 14.16 实测回 400 PGRST200「Searched for a foreign key
       * relationship between 'sale' and 'amount'」——页面看到的是一个是聚合无关的失败；
       * 更糟的是上游若真有个叫 `amount` 的关系，这句会**静默返回嵌入行**（错数据而不是报错）。
       * 实测与由此改口的说法见 roadmap §9 的「P1-3 补录」。
       *
       * 判据用**解析器自己的片段谓词**（`hasAggregateFragment`），不在代理里再写一份正则：
       * 两份「什么算聚合」的语法迟早分叉，分叉的代价是有的请求绕过闸门、有的被误拒。
       * 括号里是别的名字的（`department(name)`）不算聚合，照旧当上游语义转发——
       * 与 embed 那条边界一致（见上面 isProjectDb 的说明）。
       */
      if (!caps.aggregate && hasAggregateFragment(userQuery.get("select"))) {
        throw new ProxyError(
          422,
          "AGGREGATE_UNSUPPORTED_UPSTREAM：select 里的聚合形态（列(函数) / (group)）只在本机项目库通道实现，HTTP 上游按自己的语法理解它；行数口径请用 ?count=，其余请在上游提供已聚合的表/视图后用普通列名读",
        );
      }
      /*
       * 聚合与 embed **互斥，且聚合先判**（roadmap §5.2 的歧义条款）。
       * 一个带括号的 select 片段先问「括号里是不是聚合函数/分组标记」，是就走聚合；
       * 于是 `department(name)` 仍是关系展开，而 `amount(sum)` 不会被当成「关系 amount 的
       * name 列」报未知关系。两者混写（`dept(group),department(name)`）由聚合解析直接拒，
       * 错误里点名函数白名单——不静默丢掉 embed，也不让 embed 绕过聚合的分组语义。
       */
      const aggregate = isProjectDb ? parseAggregateWrapped(userQuery.get("select"), userQuery.get("group")) : undefined;
      /** 这一列对当前用户是否不可见：聚合源列、过滤列、排序列三条判定共用同一个问法 */
      const isHidden = (column: string) => this.deps.authorizer.fieldPolicyFor(resource, actor, column) === "hidden";
      /*
       * 聚合的字段策略必须在这里判，不能等出口的 `pruneFields`：出口按**精确列名**裁剪，
       * 而聚合的 `amount(sum)` 在出口已经改名成 `amount_sum`——那条裁剪对聚合永远不命中，
       * 于是 hidden 列的 `sum`/`max`/`min`/`count` 与分组值会原样回传（roadmap §9.7 P1-1）。
       * 判的是**源列**（分组列 + 每个聚合的列），与 embed 侧「连接键 hidden 就拒」
       * （见 applyEmbeds 里的 `keyHidden`）是同一条纪律：先看有没有权限，再生成 SQL。
       */
      if (aggregate) {
        const sourceColumns = [...aggregate.groups, ...aggregate.aggregates.map((item) => item.column)];
        for (const column of new Set(sourceColumns)) {
          if (isHidden(column)) {
            throw new ProxyError(403, `字段 ${column} 对当前用户 hidden，聚合与分组不允许基于它计算（普通读会裁剪掉这一列）`);
          }
        }
      }
      /*
       * 字段策略打在**过滤与排序**上（roadmap §9.7 P1-3 登记的另一半，方案 A）。
       * 出口裁剪解决的是「看不见这一列的值」，但请求里照样能写这一列的名字，于是两条
       * 探测路开着、每次请求泄一个比特：
       *   ①`?col=eq.x` 回不回行 = 一个判定，逐值问下去就把这一列问出来了；
       *   ②`?order=col:desc` 更直接——门禁 ㊭ 的实测：用户看不见金额，却拿到了
       *     **按金额排好的完整行序**（`qty` 回 4,2,1,1,1），一整列的顺序一次泄完。
       * 所以与聚合同一条纪律：**先问有没有权限，再生成 SQL / 转发**（等出口裁剪就晚了）。
       *
       * 三点边界：
       *  - 判的是**客户端点名的列**（`userQuery`），不是注入数据范围之后的那一份：
       *    own_org 的人每次读都被服务端注入 `org_id=…`，若 `org_id` 对他 hidden，扫注入后
       *    的 query 会让他的**所有**请求自拒（门禁 ㊴/㊵ 把这两个方向都钉住）；
       *  - `select` 里的列名不在这里拒：投影是可见性问题，出口裁剪就是正确答案（门禁 ㊲）；
       *  - **两条通道都在分派前拦**。外部通道没有解析器、列名由上游解释，但字段策略是 modu
       *    的口径，不能因为「反正是上游执行」就放行——verify:runtime §4 断言上游零命中。
       * 游标里已编码的排序键不需要单独判：游标只由一条通过了本闸门的查询发出（`buildSelect`
       * 为游标兜底补的 `id` 属于服务端选择，不是用户点名）。
       */
      const probes = referencedColumns(userQuery);
      for (const column of probes.filters) {
        if (isHidden(column)) {
          throw new ProxyError(
            403,
            `HIDDEN_FIELD_FILTER：字段 ${column} 对当前用户 hidden，不允许作为过滤条件（普通读会裁剪掉这一列，但过滤的存在与否能把它逐值探测出来）`,
          );
        }
      }
      for (const column of probes.orders) {
        if (isHidden(column)) {
          throw new ProxyError(
            403,
            `HIDDEN_FIELD_ORDER：字段 ${column} 对当前用户 hidden，不允许作为排序键（按它排序等于把这一列的完整顺序交给当前用户）`,
          );
        }
      }

      const relationFilters = await this.planRelationFilters(actor, resource, source, userQuery);
      const relationSorts = await this.planRelationSorts(actor, resource, source, userQuery);
      const flatJoins = await this.planFlatJoins(actor, resource, source, userQuery);
      const parsed = isProjectDb && !aggregate ? parseEmbedSelect(userQuery.get("select")) : { plain: [], embeds: [] };
      const mainModel = isProjectDb
        ? this.loadModelSpecs().find((item) => item.table === parseResource(resource, source.schemas?.[0] ?? "modu_app").table)
        : undefined;
      const computedNames = new Set((mainModel?.columns ?? []).filter((column) => column.computed !== undefined).map((column) => column.name));
      const wantsComputed = computedNames.size > 0 && (parsed.plain.length === 0 || parsed.plain.includes("*") || parsed.plain.some((column) => computedNames.has(column)));
      const plan = parsed.embeds.length > 0 ? this.planEmbeds(parsed.embeds, resource, source) : [];
      // 主表投影里补上外键列（关系解析要用），但**不把没请求的列返回出去**（见后面的裁剪）
      const explicit = new Set(parsed.plain);
      const useStar = parsed.plain.includes("*");
      const mainSelect =
        aggregate !== undefined || (plan.length === 0 && !wantsComputed)
          ? null
          : useStar || wantsComputed
            ? "*"
            : (() => {
                const requested = [...new Set([...parsed.plain.filter((column) => column !== "*" && !computedNames.has(column)), ...plan.map((item) => item.fkColumn)])];
                // 只请求了计算列：主查询至少取回一行物理列，计算列再按行补
                return requested.length > 0 ? requested.join(",") : "id";
              })();

      const query = new URLSearchParams();
      for (const [key, value] of userQuery.entries()) {
        if (RESERVED_QUERY_KEYS.has(key)) continue;
        if (key === "select" && mainSelect !== null) continue;
        query.append(key, value);
      }
      if (mainSelect !== null) query.set("select", mainSelect);
      /*
       * `group=` 只有本机项目库通道解释。上游不认识它——PostgREST 会把 `group` 当列名去
       * 过滤并报「列不存在」，于是「聚合」在外部数据源上变成一个看不懂的 400。
       * 转给上游前摘掉，聚合形态在两条通道上的边界是明确的：**聚合是自有库的能力**。
       */
      if (!this.isProjectDbSource(source)) query.delete("group");
      /*
       * 范围条件的两种落法必须分开（铁律 7：IR 是唯一词汇表，文本只是上游通道的适配）：
       *  - 本机项目库：IR 直接进 SQL（buildSelect/buildCount 的 scope 选项，scopeWhere 渲染），
       *    constFalse 由渲染器统一下推成 SQL 的 `false`（与列类型无关地返回空集）；
       *  - HTTP 上游：PostgREST 文本（scopeToPostgrest，恒假 = 主键 is.null）——
       *    上游只认识 query 串，这里是 IR→文本的唯一适配点。
       * 软删除条件是**服务端注入的非范围条件**（模型声明的读写语义），走 extraConditions。
       * 注意 scope 不再 append 进转发给 buildSelect 的 query——旧实现里范围条件在
       * 「query 里的用户条件」与 extraConditions 各出现一次（重复 AND，语义幂等但费解析）。
       */
      const softDelete = isProjectDb && this.isSoftDeleteResource(resource);
      const upstreamScopeParts = isProjectDb ? [] : scopeToPostgrest(conditions);
      for (const part of upstreamScopeParts) {
        query.append(part.split("=")[0]!, part.slice(part.indexOf("=") + 1));
      }
      /*
       * 总数口径走**查询控制键** `?count=exact|planned|estimated`，不是 PostgREST 的 `Prefer` 头：
       * modu 的 HTTP 入口只把 query 交给数据代理、头不透传（改它要动 F 边界外的文件），
       * 而控制键与 `range` / `select` 同族，客户端拼一条 URL 就能表达完整意图。
       * 转发给外部 PostgREST 时**换回标准 `Prefer` 头**——出去的是行业口径，进来的才是我们的控制键。
       */
      const countMode = countModeOf(userQuery.get("count"));
      /*
       * 总数口径里只有 `exact` 在两条通道上是同一件事。
       * `planned` / `estimated` 在本机项目库通道读 `pg_class.reltuples`：表没 analyze 过就是 -1，
       * 那是「不知道」，总数位写星号（§5.1 的口径）；转发给上游时我们只能把上游回的
       * `Content-Range` 原样交出去 —— PostgREST 14.16 实测一张 5 行的表在 planned/estimated 下回
       * `0-0/850`（exact 才是 `0-0/5`）。「不知道」与「一个错的数」不是同一格，
       * 所以这里与 cursor / 聚合同一条纪律：**转发前拒**，而不是让报表页显示一个 850。
       */
      if (!caps.countEstimate && (countMode === "planned" || countMode === "estimated")) {
        throw new ProxyError(
          422,
          "COUNT_MODE_UNSUPPORTED_UPSTREAM：外部数据源通道只支持 count=exact；planned/estimated 是上游估计，未 analyze 的表会回一个错的数（不是「不知道」）。要估计值请直接查数据源，或改用本机项目库通道",
        );
      }
      const result = isProjectDb
        ? await this.queryProjectDb(source, resource, "GET", query, undefined, conditions, softDelete, relationFilters, relationSorts, flatJoins)
        : await this.forward(source, resource, "GET", query.toString(), undefined, countMode);
      let rows: Record<string, unknown>[] | undefined =
        result.rows === undefined ? undefined : (result.rows as Record<string, unknown>[]);
      /*
       * 总数：两条通道同一口径（roadmap §5.1）。
       *  - HTTP 上游：直接用上游回的 `Content-Range`（我们没数过行，不冒充数过）；
       *  - 本机项目库：exact 走独立 count，planned/estimated 读 pg_class.reltuples
       *    ——与外部通道的 estimateRows 是同一个数，同一张表不因走哪条通道而换口径。
       * `total === null` 是「问了但估不出来」（表没 analyze 过，reltuples=-1），
       * 与「没问」（undefined）是两件事：Content-Range 的总数位写星号，不补一个 0。
       */
      let total: number | null | undefined;
      if (isProjectDb && countMode) {
        const ref = parseResource(resource, source.schemas?.[0] ?? "modu_app");
        total = await this.countProjectDb(ref, query, conditions, softDelete, countMode, relationFilters);
      } else if (!isProjectDb && countMode) {
        total = parseContentRangeTotal(result.contentRange);
      }
      const contentRange = countMode
        ? (result.contentRange ?? contentRangeOf(startOf(userQuery), rows?.length ?? 0, total))
        : undefined;
      if (plan.length > 0 && rows !== undefined) {
        rows = await this.applyEmbeds({ actor, dsId, rows, plan, mainResource: resource });
        /*
         * 补进投影的外键列没被显式请求就删掉——但**不能删成 embed 的结果**：
         * 页面按外键列名请求关系时（`dept_id(name)`），输出键就是那一列本身。
         */
        if (!useStar) {
          const embedKeys = new Set(plan.map((item) => item.name));
          for (const item of plan) {
            if (embedKeys.has(item.fkColumn) || explicit.has(item.fkColumn)) continue;
            for (const row of rows) delete row[item.fkColumn];
          }
        }
      }
      /*
       * 计算列（模型 computed）：读时按行求值，库中没有物理列。
       * 先于字段策略，隐藏列仍会被出口裁掉；表达式失败显式报错，不静默给 null。
       */
      if (isProjectDb && rows !== undefined && aggregate === undefined) {
        const allComputed = (mainModel?.columns ?? []).filter((column) => column.computed !== undefined);
        const computed = wantsComputed
          ? (useStar || parsed.plain.length === 0 ? allComputed : allComputed.filter((column) => parsed.plain.includes(column.name)))
          : [];
        if (computed.length > 0) {
          rows = rows.map((row) => {
            const next = { ...row };
            for (const column of computed) {
              try {
                next[column.name] = evalMbelSync(column.computed!.expr, { row: next }, this.deps.mbelFunctions ?? null);
              } catch (error) {
                throw new ProxyError(500, `COMPUTED_FAILED：计算列 ${column.name} 求值失败：${error instanceof Error ? error.message : String(error)}`);
              }
            }
            return next;
          });
        }
      }
      /*
       * 计算列请求会把主查询放宽成 `*` 以便表达式拿到 row 字段；
       * 出口仍按显式投影裁剪，避免把未请求的物理列一并回传。
       */
      if (rows !== undefined && wantsComputed && plan.length === 0 && !useStar && parsed.plain.length > 0) {
        const keep = new Set([...parsed.plain, ...plan.map((item) => item.name)]);
        for (const row of rows) {
          for (const key of Object.keys(row)) {
            if (!keep.has(key)) delete row[key];
          }
        }
      }
      /*
       * 记录级 ACL（recordAcl.recordId）：先按行 id 过滤再裁剪字段。
       * v1 在出口过滤，总数仍按上游/DB 口径（分页可能出现空页）——share/记录级
       * ACL 的完整下推留给下一版；deny 优先，失败闭合。
       */
      if (rows !== undefined && typeof this.deps.authorizer.deniedRecordIds === "function") {
        const denied = this.deps.authorizer.deniedRecordIds(resource, actor);
        if (denied.size > 0) {
          rows = rows.filter((row) => {
            if (row === null || typeof row !== "object") return true;
            const id = (row as Record<string, unknown>).id;
            return typeof id !== "string" || !denied.has(id);
          });
        }
      }
      const pruned = rows !== undefined ? applyFieldPoliciesForRows(this.deps.authorizer, resource, actor, rows) : undefined;
      await this.deps.store.writeDataAccessLog({ actor, action: "read", dsId, resource, allowed: true, statusCode: result.statusCode, scope: conditions });
      return {
        statusCode: result.statusCode,
        rows: pruned,
        contentRange,
        /*
         * 三种状态原样交给传输层，不在这里折叠：
         *  - 游标串 = 还能翻；
         *  - `null` = 这一批到底了（界面把「下一页」置灰）；
         *  - `undefined`（字段不在）= 这条查询/通道发不出游标（HTTP 上游、投影没带排序列）。
         */
        nextCursor: isProjectDb ? result.nextCursor : undefined,
      };
    } catch (error) {
      const denied = error instanceof ProxyError;
      await this.deps.store.writeDataAccessLog({
        actor,
        action: "read",
        dsId,
        resource,
        allowed: false,
        statusCode: denied ? error.statusCode : 500,
        reason: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  /**
   * 把 `关系(列)` 落到模型声明上：找到外键列、目标资源与目标主键。
   *
   * 关系的唯一来源是 `.modu/models.json` 的 `relations`（此前全仓库无人消费）。
   * 认名字按四种写法（目标模型 id / 目标表名 / 外键列 / 外键列去掉 `_id`），
   * 页面写哪种都能对上——但**不在 relations 里的名字一律拒**，不做「猜个列名 join 一下」：
   * 猜出来的关系没有授权语义。
   */
  /**
   * 平铺关系投影（flat join v1）：`flat=relation:field:as`。
   * 只支持 FK 单值关系；M2M 会产生多行，明确拒绝而不是悄悄复制主行。
   * 目标资源的读权限/字段 hidden/数据范围先判；范围条件进 JOIN ON，范围外拍成 null。
   */
  private async planFlatJoins(actor: string, resource: string, source: ProxyDataSource, userQuery: URLSearchParams): Promise<FlatJoin[]> {
    const rawList = userQuery.getAll("flat");
    if (rawList.length === 0) return [];
    if (!this.caps(source).relationJoin) {
      throw new ProxyError(422, "FLAT_JOIN_UNSUPPORTED_UPSTREAM：平铺关系投影只在本机项目库通道实现；HTTP 上游请提供视图/已展开的 REST 适配器");
    }
    const ref = parseResource(resource, source.schemas?.[0] ?? "modu_app");
    const models = this.loadModelSpecs();
    const mainModel = models.find((model) => model.table === ref.table);
    if (!mainModel) throw new ProxyError(400, `FLAT_JOIN_UNKNOWN：资源 ${resource} 不是 models.json 声明的模型`);
    return Promise.all(rawList.map(async (raw) => {
      const first = raw.indexOf(":");
      const second = first < 0 ? -1 : raw.indexOf(":", first + 1);
      if (first <= 0 || second <= 0) {
        throw new ProxyError(400, `FLAT_JOIN_FORM：flat 必须是 relation:field:as，收到 ${raw}`);
      }
      const relationName = raw.slice(0, first);
      const field = raw.slice(first + 1, second);
      const as = raw.slice(second + 1);
      if (!EMBED_IDENT.test(field) || !EMBED_IDENT.test(as)) {
        throw new ProxyError(400, `FLAT_JOIN_FIELD：field/as 必须是 snake_case 标识符（${field}/${as}）`);
      }
      const targetOf = (modelId: string): ModelSpec | undefined => models.find((model) => model.id === modelId);
      const fk = (mainModel.relations ?? []).find((item) => {
        const target = targetOf(item.references.model);
        return item.references.model === relationName || target?.table === relationName || item.column === relationName || item.column === `${relationName}_id`;
      });
      if (!fk) {
        const m2m = (mainModel.manyToMany ?? []).find((item) => {
          const target = targetOf(item.toModel);
          return item.name === relationName || item.through === relationName || item.toModel === relationName || target?.table === relationName;
        });
        if (m2m) throw new ProxyError(422, `FLAT_JOIN_M2M：关系 ${relationName} 是 N:M（会复制主行），平铺投影 v1 只支持 FK；用 embed/DataSelect`);
        throw new ProxyError(400, `FLAT_JOIN_RELATION_UNKNOWN：模型 ${mainModel.id} 未声明关系 ${relationName}`);
      }
      const target = targetOf(fk.references.model);
      if (!target) throw new ProxyError(400, `FLAT_JOIN_RELATION_UNKNOWN：关系 ${relationName} 的目标模型不存在`);
      const targetResource = qualifyLike(resource, ref.schema, target.table);
      const targetPermission = resourcePermission(targetResource, "read");
      const allowed = (await this.deps.authorizer.allow(targetPermission, actor)) && this.deps.authorizer.resourceAllowed(targetResource, actor);
      if (!allowed) throw new ProxyError(403, `FLAT_JOIN_PERMISSION：缺少目标资源读权限 ${targetPermission}`);
      if (
        this.deps.authorizer.fieldPolicyFor(resource, actor, fk.column) === "hidden" ||
        this.deps.authorizer.fieldPolicyFor(targetResource, actor, field) === "hidden" ||
        this.deps.authorizer.fieldPolicyFor(targetResource, actor, fk.references.column) === "hidden"
      ) {
        throw new ProxyError(403, `FLAT_JOIN_HIDDEN：关系 ${relationName} 的连接键或投影字段对当前用户 hidden`);
      }
      const targetConditions = await resolveMemberConditions(this.deps.authorizer.scopeConditions(targetPermission, actor, { tenantId: this.deps.tenantId }), this.deps.projectDb);
      // 目标范围直传 IR（pgliteQuery 的 scopeWhere 按别名渲染；constFalse 由 impossible 下推 false）——
      // 文本往返（scopeToPostgrest→compileWhere 再解析）在这条链路上删除
      const targetScope = targetConditions;
      return {
        mainSchema: ref.schema,
        mainTable: ref.table,
        mainColumn: fk.column,
        targetSchema: MODEL_APP_SCHEMA,
        targetTable: target.table,
        targetColumn: fk.references.column,
        field,
        as,
        targetScope,
      } satisfies FlatJoin;
    }));
  }

  /**
   * 关系排序（join sort v1）：`relorder=relation:field:asc|desc`。
   *
   * 与关系过滤同一套目标权限/范围/字段策略闸门；只在本机项目库通道执行，
   * 且不能与键集游标同时使用（排序表达式不是真实列，游标编码不了）。
   */
  private async planRelationSorts(actor: string, resource: string, source: ProxyDataSource, userQuery: URLSearchParams): Promise<RelationSort[]> {
    const rawList = userQuery.getAll("relorder");
    if (rawList.length === 0) return [];
    if (!this.caps(source).relationJoin) {
      throw new ProxyError(422, "JOIN_SORT_UNSUPPORTED_UPSTREAM：关系排序只在本机项目库通道实现；HTTP 上游请提供已排好的视图/REST 适配器");
    }
    if (userQuery.get("cursor") !== null) {
      throw new ProxyError(400, "JOIN_SORT_CURSOR：关系排序不能与键集游标同时使用（排序表达式不是真实列，游标编码不了）");
    }
    const ref = parseResource(resource, source.schemas?.[0] ?? "modu_app");
    const models = this.loadModelSpecs();
    const mainModel = models.find((model) => model.table === ref.table);
    if (!mainModel) throw new ProxyError(400, `JOIN_UNKNOWN：资源 ${resource} 不是 models.json 声明的模型`);

    return Promise.all(rawList.map(async (raw) => {
      const first = raw.indexOf(":");
      const second = first < 0 ? -1 : raw.indexOf(":", first + 1);
      if (first <= 0 || second <= 0) {
        throw new ProxyError(400, `JOIN_SORT_FORM：relorder 必须是 relation:field:asc|desc，收到 ${raw}`);
      }
      const relationName = raw.slice(0, first);
      const field = raw.slice(first + 1, second);
      const order = raw.slice(second + 1) === "desc" ? "desc" : "asc";
      if (!EMBED_IDENT.test(field)) throw new ProxyError(400, `JOIN_SORT_FIELD：字段名非法 ${field}`);

      const targetOf = (modelId: string): ModelSpec | undefined => models.find((model) => model.id === modelId);
      const fk = (mainModel.relations ?? []).find((item) => {
        const target = targetOf(item.references.model);
        return item.references.model === relationName || target?.table === relationName || item.column === relationName || item.column === `${relationName}_id`;
      });
      const m2m = fk
        ? undefined
        : (mainModel.manyToMany ?? []).find((item) => {
            const target = targetOf(item.toModel);
            return item.name === relationName || item.through === relationName || item.toModel === relationName || target?.table === relationName;
          });
      if (!fk && !m2m) throw new ProxyError(400, `JOIN_SORT_RELATION_UNKNOWN：模型 ${mainModel.id} 未声明关系 ${relationName}`);
      const target = targetOf(fk ? fk.references.model : m2m!.toModel);
      if (!target) throw new ProxyError(400, `JOIN_SORT_RELATION_UNKNOWN：关系 ${relationName} 的目标模型不存在`);
      const mainColumn = fk ? fk.column : m2m!.fromColumn;
      const targetColumn = fk ? fk.references.column : m2m!.toColumn;
      const targetResource = qualifyLike(resource, ref.schema, target.table);
      const targetPermission = resourcePermission(targetResource, "read");
      const allowed = (await this.deps.authorizer.allow(targetPermission, actor)) && this.deps.authorizer.resourceAllowed(targetResource, actor);
      if (!allowed) throw new ProxyError(403, `JOIN_SORT_PERMISSION：缺少目标资源读权限 ${targetPermission}`);
      if (
        this.deps.authorizer.fieldPolicyFor(resource, actor, mainColumn) === "hidden" ||
        this.deps.authorizer.fieldPolicyFor(targetResource, actor, field) === "hidden" ||
        this.deps.authorizer.fieldPolicyFor(targetResource, actor, targetColumn) === "hidden"
      ) {
        throw new ProxyError(403, `JOIN_SORT_HIDDEN：关系 ${relationName} 的连接键或排序字段对当前用户 hidden`);
      }
      const targetConditions = await resolveMemberConditions(this.deps.authorizer.scopeConditions(targetPermission, actor, { tenantId: this.deps.tenantId }), this.deps.projectDb);
      // 目标范围直传 IR（pgliteQuery 的 scopeWhere 按别名渲染；constFalse 由 impossible 下推 false）——
      // 文本往返（scopeToPostgrest→compileWhere 再解析）在这条链路上删除
      const targetScope = targetConditions;
      return {
        mainSchema: ref.schema,
        mainTable: ref.table,
        mainColumn,
        targetSchema: MODEL_APP_SCHEMA,
        targetTable: target.table,
        targetColumn,
        field,
        order,
        ...(m2m
          ? { link: { schema: MODEL_APP_SCHEMA, table: m2m.through, fromColumn: LINK_FROM_COLUMN, toColumn: LINK_TO_COLUMN } }
          : {}),
        targetScope,
      } satisfies RelationSort;
    }));
  }

  /**
   * 关系过滤（join filter v1）：`rel=relation:field:op:value`。
   *
   * 只在本机项目库通道执行；目标资源的读权限、字段 hidden、数据范围全部先判，
   * 再交给编译期生成 EXISTS。外接 HTTP 上游没有等价语义，转发前拒绝。
   */
  private async planRelationFilters(actor: string, resource: string, source: ProxyDataSource, userQuery: URLSearchParams): Promise<RelationFilter[]> {
    const rawList = userQuery.getAll("rel");
    if (rawList.length === 0) return [];
    if (!this.caps(source).relationJoin) {
      throw new ProxyError(422, "JOIN_UNSUPPORTED_UPSTREAM：关系过滤只在本机项目库通道实现；HTTP 上游请用已展开的视图/REST 适配器");
    }
    const ref = parseResource(resource, source.schemas?.[0] ?? "modu_app");
    const models = this.loadModelSpecs();
    const mainModel = models.find((model) => model.table === ref.table);
    if (!mainModel) throw new ProxyError(400, `JOIN_UNKNOWN：资源 ${resource} 不是 models.json 声明的模型`);

    const termOf = (op: string, value: string): string => {
      switch (op) {
        case "eq":
        case "neq":
        case "gt":
        case "gte":
        case "lt":
        case "lte":
          if (value === "") throw new ProxyError(400, `JOIN_VALUE：算子 ${op} 需要值`);
          return `${op}.${value}`;
        case "contains":
          if (value === "") throw new ProxyError(400, "JOIN_VALUE：contains 需要值");
          return `ilike.%${value}%`;
        case "startsWith":
          if (value === "") throw new ProxyError(400, "JOIN_VALUE：startsWith 需要值");
          return `ilike.${value}%`;
        case "in": {
          if (value === "") throw new ProxyError(400, "JOIN_VALUE：in 需要非空值集合");
          const values = value.split(",").map((item) => item.trim()).filter(Boolean);
          if (values.length === 0) throw new ProxyError(400, "JOIN_VALUE：in 需要非空值集合");
          return `in.(${values.map((item) => `"${item}"`).join(",")})`;
        }
        case "isNull":
          return "is.null";
        default:
          throw new ProxyError(400, `JOIN_OP：不支持的关系过滤算子 ${op}`);
      }
    };

    return Promise.all(rawList.map(async (raw) => {
      const first = raw.indexOf(":");
      const second = first < 0 ? -1 : raw.indexOf(":", first + 1);
      const third = second < 0 ? -1 : raw.indexOf(":", second + 1);
      if (first <= 0 || second <= 0 || third <= 0) {
        throw new ProxyError(400, `JOIN_FORM：rel 必须是 relation:field:op:value，收到 ${raw}`);
      }
      const relationName = raw.slice(0, first);
      const field = raw.slice(first + 1, second);
      const op = raw.slice(second + 1, third);
      const value = raw.slice(third + 1);
      if (!EMBED_IDENT.test(field)) throw new ProxyError(400, `JOIN_FIELD：字段名非法 ${field}`);

      const targetOf = (modelId: string): ModelSpec | undefined => models.find((model) => model.id === modelId);
      const fk = (mainModel.relations ?? []).find((item) => {
        const target = targetOf(item.references.model);
        return item.references.model === relationName || target?.table === relationName || item.column === relationName || item.column === `${relationName}_id`;
      });
      const m2m = fk
        ? undefined
        : (mainModel.manyToMany ?? []).find((item) => {
            const target = targetOf(item.toModel);
            return item.name === relationName || item.through === relationName || item.toModel === relationName || target?.table === relationName;
          });
      if (!fk && !m2m) {
        throw new ProxyError(400, `JOIN_RELATION_UNKNOWN：模型 ${mainModel.id} 未声明关系 ${relationName}`);
      }
      const target = targetOf(fk ? fk.references.model : m2m!.toModel);
      if (!target) throw new ProxyError(400, `JOIN_RELATION_UNKNOWN：关系 ${relationName} 的目标模型不存在`);
      const mainColumn = fk ? fk.column : m2m!.fromColumn;
      const targetColumn = fk ? fk.references.column : m2m!.toColumn;
      const targetResource = qualifyLike(resource, ref.schema, target.table);
      const targetPermission = resourcePermission(targetResource, "read");
      const allowed = (await this.deps.authorizer.allow(targetPermission, actor)) && this.deps.authorizer.resourceAllowed(targetResource, actor);
      if (!allowed) throw new ProxyError(403, `JOIN_PERMISSION：缺少目标资源读权限 ${targetPermission}`);
      if (
        this.deps.authorizer.fieldPolicyFor(resource, actor, mainColumn) === "hidden" ||
        this.deps.authorizer.fieldPolicyFor(targetResource, actor, field) === "hidden" ||
        this.deps.authorizer.fieldPolicyFor(targetResource, actor, targetColumn) === "hidden"
      ) {
        throw new ProxyError(403, `JOIN_HIDDEN：关系 ${relationName} 的连接键或过滤字段对当前用户 hidden`);
      }
      const targetConditions = await resolveMemberConditions(this.deps.authorizer.scopeConditions(targetPermission, actor, { tenantId: this.deps.tenantId }), this.deps.projectDb);
      // 目标范围直传 IR（pgliteQuery 的 scopeWhere 按别名渲染；constFalse 由 impossible 下推 false）——
      // 文本往返（scopeToPostgrest→compileWhere 再解析）在这条链路上删除
      const targetScope = targetConditions;
      return {
        mainSchema: ref.schema,
        mainTable: ref.table,
        mainColumn,
        targetSchema: MODEL_APP_SCHEMA,
        targetTable: target.table,
        targetColumn,
        field,
        term: termOf(op, value),
        ...(m2m
          ? { link: { schema: MODEL_APP_SCHEMA, table: m2m.through, fromColumn: LINK_FROM_COLUMN, toColumn: LINK_TO_COLUMN } }
          : {}),
        targetScope,
      } satisfies RelationFilter;
    }));
  }

  private planEmbeds(embeds: EmbedHint[], resource: string, source: ProxyDataSource): ResolvedEmbed[] {
    if (embeds.length > EMBED_MAX_RELATIONS) {
      throw new ProxyError(400, `EMBED_TOO_MANY_RELATIONS：一条请求最多展开 ${EMBED_MAX_RELATIONS} 个关系（收到 ${embeds.length} 个）`);
    }
    const ref = parseResource(resource, source.schemas?.[0] ?? "modu_app");
    const models = this.loadModelSpecs();
    const mainModel = models.find((model) => model.table === ref.table);
    return embeds.map((hint) => {
      /*
       * 1) 先按单列外键解析（`relations`）。一个关系名可能同时命中目标模型 id 和外键列；
       *    命中多条不同外键列时拒掉，不靠排序猜。
       */
      const matches = (mainModel?.relations ?? []).filter((item) => {
        const targetModel = models.find((model) => model.id === item.references.model);
        return item.references.model === hint.name || targetModel?.table === hint.name || item.column === hint.name || item.column === `${hint.name}_id`;
      });
      const distinctColumns = new Set(matches.map((item) => item.column));
      if (distinctColumns.size > 1) {
        throw new ProxyError(400, `EMBED_RELATION_AMBIGUOUS：关系名「${hint.name}」在模型 ${ref.table} 上命中多条外键列（${[...distinctColumns].join("/")}）——请改用外键列名请求`);
      }
      const relation = matches[0];
      if (relation) {
        const targetModel = models.find((model) => model.id === relation.references.model);
        if (!targetModel) {
          throw new ProxyError(400, `EMBED_RELATION_UNKNOWN：关系「${hint.name}」指向未声明的模型 ${relation.references.model}`);
        }
        if (!EMBED_IDENT.test(relation.column)) {
          throw new ProxyError(400, `EMBED_RELATION_UNKNOWN：关系「${hint.name}」的外键列名非法：${relation.column}`);
        }
        return {
          ...hint,
          type: "fk",
          fkColumn: relation.column,
          targetPk: EMBED_IDENT.test(relation.references.column) ? relation.references.column : "id",
          targetResource: qualifyLike(resource, ref.schema, targetModel.table),
        };
      }

      /*
       * 2) 再按 N:M 声明解析（`manyToMany`）。M2M 的主表键不是外键列，而是
       *    `fromColumn`（通常是 id 或业务键）；拼回走连接表。
       */
      const m2mMatches = (mainModel?.manyToMany ?? []).filter((item) => {
        const targetModel = models.find((model) => model.id === item.toModel);
        return item.name === hint.name || item.through === hint.name || item.toModel === hint.name || targetModel?.table === hint.name;
      });
      if (m2mMatches.length > 1) {
        throw new ProxyError(400, `EMBED_RELATION_AMBIGUOUS：关系名「${hint.name}」在模型 ${ref.table} 上命中多条 N:M 声明（${m2mMatches.map((item) => item.name).join("/")}）——请改用关系名请求`);
      }
      const m2m = m2mMatches[0];
      if (!m2m) {
        throw new ProxyError(
          400,
          `EMBED_RELATION_UNKNOWN：模型 ${ref.table} 未声明关系「${hint.name}」` +
            `（relations 需要 { column, references: { model, column } }，N:M 需要 manyToMany: { name, through, fromColumn, toModel, toColumn }）`,
        );
      }
      const targetModel = models.find((model) => model.id === m2m.toModel);
      if (!targetModel) {
        throw new ProxyError(400, `EMBED_RELATION_UNKNOWN：N:M 关系「${hint.name}」指向未声明的模型 ${m2m.toModel}`);
      }
      if (!EMBED_IDENT.test(m2m.through) || !EMBED_IDENT.test(m2m.fromColumn) || !EMBED_IDENT.test(m2m.toColumn)) {
        throw new ProxyError(400, `EMBED_RELATION_UNKNOWN：N:M 关系「${hint.name}」的 through/fromColumn/toColumn 含非法标识符`);
      }
      return {
        ...hint,
        type: "m2m",
        fkColumn: m2m.fromColumn,
        targetPk: m2m.toColumn,
        targetResource: qualifyLike(resource, ref.schema, targetModel.table),
        linkTable: m2m.through,
        linkFromColumn: LINK_FROM_COLUMN,
        linkToColumn: LINK_TO_COLUMN,
      };
    });
  }

  /**
   * 关系展开的取数与拼回（**不是 join**）：主表查完 → 归集外键 → 每个目标发一条
   * `id = any($1)` → 内存拼回。
   *
   * 关键约束：目标行必须走 `this.read()` 这同一条读通道。授权、资源 ACL、数据范围下推、
   * 字段裁剪、访问日志都在那里——另开一条取数路径就等于给 embed 单开一套权限判定，
   * 而两套判定的差集永远是洞。
   */
  private async applyEmbeds(params: {
    actor: string;
    dsId: string;
    rows: Record<string, unknown>[];
    plan: ResolvedEmbed[];
    mainResource: string;
  }): Promise<Record<string, unknown>[]> {
    const { actor, dsId, rows, plan, mainResource } = params;
    if (rows.length > EMBED_MAX_MAIN_ROWS) {
      throw new ProxyError(400, `EMBED_TOO_MANY_ROWS：主表返回 ${rows.length} 行（>${EMBED_MAX_MAIN_ROWS}），拒绝展开关系。请加分页/过滤后再 embed，或改用批量接口。`);
    }
    for (const item of plan) {
      const targetPermission = resourcePermission(item.targetResource, "read");
      const allowed = (await this.deps.authorizer.allow(targetPermission, actor)) && this.deps.authorizer.resourceAllowed(item.targetResource, actor);
      const ids = [...new Set(rows.map((row) => row[item.fkColumn]).filter((value) => value !== null && value !== undefined))];
      /** 被拒/无关联时写什么：FK 是 null，M2M 是空数组（「没有成员」不是「看不到成员」） */
      const emptyValue = item.type === "m2m" ? [] : null;

      if (!allowed) {
        await this.deps.store.writeDataAccessLog({
          actor,
          action: "read",
          dsId,
          resource: item.targetResource,
          allowed: false,
          statusCode: 403,
          reason: `embed 关系「${item.name}」未授权（缺少权限码 ${targetPermission}）`,
        });
        for (const row of rows) {
          if (row[item.fkColumn] === null || row[item.fkColumn] === undefined) {
            row[item.name] = emptyValue;
            continue;
          }
          row[item.name] = emptyValue;
          markDenied(row, "__permission_denied", item.name);
        }
        continue;
      }

      /*
       * 连接键本身也可能是 hidden 的字段：主表键 hidden（看不到「连到谁」）与目标键 hidden
       * （看不到「谁连过来」）都必须按权限拒绝标记，不能让 undefined 当键把所有行判成
       * 「目标不存在」。
       */
      const sourceKeyHidden = this.deps.authorizer.fieldPolicyFor(mainResource, actor, item.fkColumn) === "hidden";
      const keyHidden = this.deps.authorizer.fieldPolicyFor(item.targetResource, actor, item.targetPk) === "hidden";
      if (sourceKeyHidden || keyHidden) {
        await this.deps.store.writeDataAccessLog({
          actor,
          action: "read",
          dsId,
          resource: item.targetResource,
          allowed: false,
          statusCode: 403,
          reason: `embed 关系「${item.name}」的连接键对当前用户 hidden（主表=${item.fkColumn}，目标=${item.targetPk}）`,
        });
        for (const row of rows) {
          if (row[item.fkColumn] === null || row[item.fkColumn] === undefined) row[item.name] = emptyValue;
          else {
            row[item.name] = emptyValue;
            markDenied(row, "__permission_denied", item.name);
          }
        }
        continue;
      }

      if (ids.length > EMBED_MAX_FK_IDS) {
        throw new ProxyError(400, `EMBED_BATCH_TOO_LARGE：关系「${item.name}」单批 ${ids.length} 个 id（上限 ${EMBED_MAX_FK_IDS}）。请分页后再 embed。`);
      }

      /*
       * M2M：先读连接表拿 from_key → to_key 的映射，再按目标键批量取目标行。
       * 连接表是平台内部结构（只有两个键，没有业务字段），读它不经过资源授权；
       * 目标资源的权限、范围、字段策略仍由下面的 this.read 完整执行。
       */
      let targetIdsBySource: Map<string, string[]> | undefined;
      let targetIds: unknown[] = ids;
      if (item.type === "m2m") {
        const db = this.deps.projectDb;
        if (!db) throw new ProxyError(503, `关系「${item.name}」是 N:M，但服务端未打开项目库`);
        targetIdsBySource = new Map();
        if (ids.length > 0) {
          const linkSql =
            `select "${item.linkFromColumn}"::text as from_key, "${item.linkToColumn}"::text as to_key ` +
            `from "${MODEL_APP_SCHEMA}"."${item.linkTable}" ` +
            `where "${item.linkFromColumn}"::text = any($1::text[])`;
          const linkRows = await db.query<{ from_key: string; to_key: string }>(linkSql, [ids.map((value) => String(value))]);
          for (const link of linkRows.rows) {
            const list = targetIdsBySource.get(link.from_key) ?? [];
            list.push(link.to_key);
            targetIdsBySource.set(link.from_key, list);
          }
        }
        targetIds = [...new Set([...targetIdsBySource.values()].flat())];
        if (targetIds.length > EMBED_MAX_FK_IDS) {
          throw new ProxyError(400, `EMBED_BATCH_TOO_LARGE：N:M 关系「${item.name}」单批 ${targetIds.length} 个目标 id（上限 ${EMBED_MAX_FK_IDS}）。请分页后再 embed。`);
        }
      }

      const byId = new Map<string, Record<string, unknown>>();
      if (targetIds.length > 0) {
        const sub = new URLSearchParams();
        /*
         * `all` 时**不写 select**：整条 sub-read 走目标资源自己的读路径，字段策略在它的出口
         * 生效，数据范围也在它里面生效。这里若替换成「模型声明的全列」再 select，等于代理层
         * 替目标宣布哪些列能给——hidden 列会从这里绕出去。
         */
        if (item.projection.kind === "columns") {
          const projection = [...new Set([item.targetPk, ...item.projection.columns])];
          sub.set("select", projection.join(","));
        }
        sub.set(item.targetPk, postgrestInList(targetIds));
        const related = await this.read(actor, dsId, item.targetResource, sub);
        for (const row of related.rows ?? []) {
          if (row !== null && typeof row === "object") {
            const key = String((row as Record<string, unknown>)[item.targetPk]);
            byId.set(key, row as Record<string, unknown>);
          }
        }
      }
      /*
       * 「目标行没回来」有两种真相，必须分开标：
       *  - 该资源对当前 actor 有范围条件 → 大概率被数据范围过滤（标 __scope_denied）；
       *  - 完全没有范围条件（不设限）→ 目标行真不存在，是悬空引用（标 __fk_missing）。
       */
      const scoped = this.deps.authorizer.scopeConditions(targetPermission, actor, { tenantId: this.deps.tenantId }).length > 0;

      if (item.type === "m2m") {
        for (const row of rows) {
          const sourceKey = row[item.fkColumn];
          const sourceId = sourceKey === null || sourceKey === undefined ? "" : String(sourceKey);
          const linked = targetIdsBySource?.get(sourceId) ?? [];
          const values: Array<Record<string, unknown>> = [];
          for (const targetId of linked) {
            const hit = byId.get(String(targetId));
            if (hit === undefined) {
              markDenied(row, scoped ? "__scope_denied" : "__fk_missing", item.name);
              continue;
            }
            const value: Record<string, unknown> = { ...hit };
            if (item.projection.kind === "columns" && !item.projection.columns.includes(item.targetPk)) delete value[item.targetPk];
            values.push(value);
          }
          row[item.name] = values;
        }
        continue;
      }

      for (const row of rows) {
        const fk = row[item.fkColumn];
        if (fk === null || fk === undefined) {
          row[item.name] = null;
          continue;
        }
        const hit = byId.get(String(fk));
        if (hit === undefined) {
          row[item.name] = null;
          markDenied(row, scoped ? "__scope_denied" : "__fk_missing", item.name);
          continue;
        }
        const value: Record<string, unknown> = { ...hit };
        /*
         * 主键只是拼回用的钥匙：`department(name)` 没请求它就不回传（页面读什么 = 声明要什么）。
         * `department(*)` 是另一种语义——请求的正是「这一行的可见列」，主键本身可见，所以留着。
         */
        if (item.projection.kind === "columns" && !item.projection.columns.includes(item.targetPk)) delete value[item.targetPk];
        row[item.name] = value;
      }
    }
    return rows;
  }

  /** 模型声明（embed 的关系唯一来源）：按实例惰性读一次 */
  private modelSpecsCache: ModelSpec[] | undefined;

  private loadModelSpecs(): ModelSpec[] {
    if (this.modelSpecsCache !== undefined) return this.modelSpecsCache;
    const projectDir = this.deps.projectDir;
    if (!projectDir) return (this.modelSpecsCache = []);
    const file = path.join(projectDir, ".modu", "models.json");
    if (!existsSync(file)) return (this.modelSpecsCache = []);
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    // 形态解析走 parseModelsFile 单源（与 logicService.loadProjectModels 同一份），形态不对就是配置错
    try {
      return (this.modelSpecsCache = parseModelsFile(parsed, ".modu/models.json"));
    } catch (error) {
      throw new ProxyError(500, `${error instanceof Error ? error.message : String(error)}：${file}`);
    }
  }

  /** 该物理表是否声明了页面级乐观锁（v2.11 ⑤；表名按模型 table 匹配，与 parseResource 同口径；B1 段白名单同源常量） */
  private isOptimisticLockTable(ref: TableRef): boolean {
    if (ref.schema !== APP_SCHEMA) return false;
    return this.loadModelSpecs().some((model) => model.table === ref.table && model.optimisticLock === true);
  }

  /**
   * 自有项目库的乐观锁更新（v2.11 ⑤，服务端写网关 = 唯一裁判）。
   *
   * 语义（与命令管道 modu_cmd_entity 的 CAS 同一形状，见 enterprise-hardening.md §2）：
   *  - id 与 version **同时匹配**才更新，且 `version = version + 1` 并进同一条 UPDATE——
   *    行锁的原子性就是「并发双写只有一方赢」的全部实现，不是先读后写的两步棋。
   *  - 不符 → 409 VERSION_CONFLICT（带当前版本，供日志定位；人话文案在前端单源映射）。
   *  - 0 行不等于「猜一个原因」：先探测行在不在——在 = 版本冲突（409），
   *    不在 = 目标不存在（404 ROW_NOT_FOUND）。返回 200 + 空行集是盲写时代的
   *    静默假成功，这条路上禁止。
   *  - 缺 expected_version → 422 VERSION_REQUIRED **显式拒绝**。为什么不放行无 CAS 的写：
   *    那等于宣布「老页面可以静默失去保护」，而静默覆盖正是本功能要消灭的故障；
   *    当场报错让未接线的页面被点名，修复责任清晰。
   *
   * 通道一致性（铁律 7）：SQL 只依赖 ProjectDb 接口（query + 占位符参数），
   * 真 PG（DSN，PgProjectDb）与 PGlite（memory/文件）跑**同一份代码、同一份判定**。
   */
  private async casUpdate(
    db: ProjectDb,
    ref: TableRef,
    id: string,
    body: Record<string, unknown>,
    expectedRaw: string | null,
    scope: ScopeCondition[] = [],
  ): Promise<{ statusCode: number; rows?: unknown[] }> {
    if (expectedRaw === null) {
      throw new ProxyError(
        422,
        `VERSION_REQUIRED：${ref.schema}.${ref.table} 声明了 optimisticLock，PATCH 必须携带 expected_version（来自行自身的 version，不来自用户输入）。未携带时**拒绝写入**而不是静默做一次无版本保护的盲写——静默降级等于把「后写者覆盖」重新放进来。`,
      );
    }
    const trimmed = expectedRaw.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new ProxyError(422, `VALUE_INVALID：expected_version 必须是十进制非负整数（收到 ${expectedRaw}）`);
    }
    const expected = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(expected)) {
      throw new ProxyError(422, `VALUE_INVALID：expected_version 超出安全整数范围（收到 ${trimmed}）`);
    }
    // version 是引擎管理列：写体里出现一律剥掉（防止把旧版本号当数据写回去、令 CAS 形同虚设）
    const writable: Record<string, unknown> = { ...body };
    delete writable[MODEL_VERSION_COLUMN.name];
    delete writable.id;
    const keys = Object.keys(writable);
    if (keys.length === 0) throw new ProxyError(422, "BODY_EMPTY：update 请求体没有可写字段（version 为引擎管理列，不计入）");
    for (const key of keys) {
      if (!IDENT.test(key)) throw new ProxyError(422, `COLUMN_INVALID：字段名非法：${key}`);
    }
    const params: unknown[] = keys.map((key) => encodeValue(writable[key]));
    const sets = keys.map((key, index) => `"${key}" = $${index + 1}`).join(", ");
    // 数据范围下推（铁律 7）：CAS 的 WHERE = id + version + scope。范围外的行对当前用户
    // 「不存在」——探测也带同一份 scope，不给「行在但版本不符」这个泄露存在性的回答。
    const rendered = scopeWhere(scope, params);
    params.push(id);
    const idIndex = params.length;
    params.push(expected);
    const evIndex = params.length;
    const whereParts = [`"id" = $${idIndex}`, `"${MODEL_VERSION_COLUMN.name}" = $${evIndex}`, ...rendered.clauses];
    if (rendered.impossible) whereParts.push("false");
    const sql =
      `update "${ref.schema}"."${ref.table}" set ${sets}, "${MODEL_VERSION_COLUMN.name}" = "${MODEL_VERSION_COLUMN.name}" + 1` +
      ` where ${whereParts.join(" and ")} returning *`;
    const result = await db.query<Record<string, unknown>>(sql, params);
    if (result.rows[0]) return { statusCode: 200, rows: result.rows };
    const probeParams: unknown[] = [id];
    const probeScope = scopeWhere(scope, probeParams);
    const probeWhere = [`"id" = $1`, ...probeScope.clauses];
    if (probeScope.impossible) probeWhere.push("false");
    const current = await db.query<Record<string, unknown>>(
      `select "${MODEL_VERSION_COLUMN.name}" from "${ref.schema}"."${ref.table}" where ${probeWhere.join(" and ")}`,
      probeParams,
    );
    if (current.rows.length > 0) {
      throw new ProxyError(
        409,
        `VERSION_CONFLICT：${ref.schema}.${ref.table}#${id} 期望版本 ${expected}，当前版本 ${String(current.rows[0]![MODEL_VERSION_COLUMN.name])}——本次写入未生效（后写者不静默覆盖）`,
      );
    }
    throw new ProxyError(404, `ROW_NOT_FOUND：${ref.schema}.${ref.table} 不存在 id=${id}（更新目标已被删除，或在当前用户的数据范围之外——这不是版本冲突）`);
  }

  /** 写网关：白名单 → 权限 → ACL → 字段 → 转发 → 审计必写（铁律 2 服务端形态） */
  /** 写前快照（仅项目库；外部源不记录历史） */
  private async historyRowsBefore(source: ProxyDataSource, resource: string, id: string): Promise<Array<Record<string, unknown>>> {
    if (!this.isProjectDbSource(source) || !this.deps.projectDb || !id) return [];
    const ref = parseResource(resource, source.schemas?.[0] ?? "modu_app");
    const result = await this.deps.projectDb.query<Record<string, unknown>>(
      `select * from "${ref.schema}"."${ref.table}" where id = $1`,
      [id],
    );
    return result.rows;
  }

  /** 业务写落变更历史：POST=insert / PATCH=update / DELETE=delete；快照为写后行（删除用写前） */
  private async recordWriteHistory(
    source: ProxyDataSource,
    actor: string,
    resource: string,
    method: "POST" | "PATCH" | "DELETE",
    before: Array<Record<string, unknown>>,
    after: Array<Record<string, unknown>> | undefined,
  ): Promise<void> {
    if (!this.isProjectDbSource(source)) return;
    const action = method === "POST" ? "insert" : method === "PATCH" ? "update" : "delete";
    const rows = after && after.length > 0 ? after : before;
    for (const row of rows) {
      const id = row.id === undefined || row.id === null ? "" : String(row.id);
      if (!id) continue;
      await this.deps.store.writeHistory({
        resource,
        rowId: id,
        action,
        actor,
        command: `data.${method.toLowerCase()}`,
        runId: "",
        snapshot: row,
      });
    }
  }

  /** 软删除模型判定：模型声明 softDelete 才改变读写语义 */
  private isSoftDeleteResource(resource: string): boolean {
    const ref = parseResource(resource, "modu_app");
    return this.loadModelSpecs().some((model) => model.table === ref.table && model.softDelete === true);
  }

  async write(actor: string, dsId: string, resource: string, method: "POST" | "PATCH" | "DELETE", body: Record<string, unknown> | undefined, userQuery: URLSearchParams): Promise<{ statusCode: number; rows?: unknown[] }> {
    const permission = resourcePermission(resource, "update");
    const deny = async (statusCode: number, reason: string): Promise<never> => {
      await this.deps.store.writeDataAccessLog({ actor, action: method, dsId, resource, allowed: false, statusCode, reason });
      throw new ProxyError(statusCode, reason);
    };
    try {
      const source = this.requireSource(dsId);
      if (source.readOnly === true || source.writable !== true) {
        await deny(403, `数据源 ${dsId} 未显式开启写白名单（writable，铁律 2 服务端形态）`);
      }
      if (source.writableResources !== undefined && !source.writableResources.includes(resource)) {
        await deny(403, `资源 ${resource} 不在写白名单`);
      }
      if (!(await this.deps.authorizer.allow(permission, actor))) {
        await deny(403, `缺少权限码：${permission}`);
      }
      if (!this.deps.authorizer.resourceAllowed(resource, actor)) {
        await deny(403, `资源 ACL 拒绝：${resource}`);
      }
      if (body !== undefined) {
        for (const field of Object.keys(body)) {
          if (this.deps.authorizer.fieldPolicyFor(resource, actor, field) === "hidden") {
            await deny(422, `字段 ${field} 对当前用户 hidden，禁止写入`);
          }
        }
      }
      if (body !== undefined && this.isProjectDbSource(source)) {
        const ref = parseResource(resource, source.schemas?.[0] ?? "modu_app");
        const model = this.loadModelSpecs().find((item) => item.table === ref.table);
        const computed = new Set((model?.columns ?? []).filter((column) => column.computed !== undefined).map((column) => column.name));
        for (const field of Object.keys(body)) {
          if (computed.has(field)) await deny(422, `字段 ${field} 是计算列，只读，禁止写入`);
        }
      }
      // 数据范围下推（铁律 7）：**写路径与读路径同一份判定**——memberOf 同样要先解析，
      // 条件以 IR 形态传给项目库 SQL（scopeWhere 渲染进 UPDATE/DELETE 的 WHERE），
      // 给上游转发时才渲染成 PostgREST 文本。旧实现算完即丢（传给只认 GET 分支的参数），
      // 知道行 id 就能跨 own_org 边界改删——这是本文件曾有过的最大安全洞。
      const conditions = await resolveMemberConditions(
        this.deps.authorizer.scopeConditions(permission, actor, { tenantId: this.deps.tenantId }),
        this.deps.projectDb,
      );
      const pk = userQuery.get("pk") ?? "id";
      let query = "";
      if (method !== "POST") {
        const rawId = userQuery.get(pk) ?? userQuery.get("id");
        const id = rawId !== null && rawId !== undefined ? writeIdValue(rawId) : (body?.[pk] !== undefined ? String(body[pk]) : "");
        if (!id) await deny(422, `${method} 缺少目标 id（?id= 或 body.${pk}）`);
        // 上游通道：范围条件以 PostgREST 文本 AND 进定位 query（上游自己执行行级过滤）
        const upstreamScope = this.isProjectDbSource(source) ? [] : scopeToPostgrest(conditions);
        query = [`${pk}=eq.${encodeURIComponent(id)}`, ...upstreamScope].join("&");
      }
      /*
       * 乐观锁是**自有项目库通道**的能力（判定依据是 modu 的模型声明与 version 列）。
       * 外部 HTTP 上游不认识 expected_version——转发过去要么被当列名报错、要么被忽略：
       * 两种都是「调用方要求了保护但没得到」。与 cursor/聚合同一条纪律：在转发前拒。
       */
      if (!this.caps(source).cas && userQuery.get(EXPECTED_VERSION_QUERY_KEY) !== null) {
        await deny(422, "CAS_UNSUPPORTED_UPSTREAM：乐观锁写（expected_version）只在本机项目库通道实现，HTTP 上游不替 modu 判版本");
      }
      const historyPk = userQuery.get("pk") ?? "id";
      const historyId = method === "POST"
        ? (body?.[historyPk] !== undefined ? String(body[historyPk]) : "")
        : (userQuery.get("id") ?? userQuery.get(historyPk) ?? (body?.[historyPk] !== undefined ? String(body[historyPk]) : ""));
      const historyBefore = method === "POST" ? [] : await this.historyRowsBefore(source, resource, historyId).catch(() => [] as Array<Record<string, unknown>>);
      const softDelete = this.isProjectDbSource(source) && this.isSoftDeleteResource(resource);
      const restore = softDelete && method === "PATCH" && userQuery.get("restore") === "1";
      if (userQuery.get("restore") !== null && !softDelete) {
        await deny(422, "RESTORE_UNSUPPORTED：只有声明 softDelete 的模型支持恢复");
      }
      const effectiveMethod = method === "DELETE" && softDelete ? "PATCH" : method;
      let effectiveBody = restore ? { deleted_at: null } : method === "DELETE" && softDelete ? { deleted_at: new Date().toISOString() } : body;
      /*
       * 多租户插入注入（铁律 7 表：tenant_id 由服务端强制注入）：
       * 条件来源是 scopeConditions 算出的 tenantEq（服务端权威值，客户端不可选）；
       * 只对模型声明了该列的表注入（列不存在就注入 = 每次插入都 500）；
       * **服务端值覆盖请求体同名值**（`{...body, tenant_id: 服务端值}`）——注入不可伪造。
       */
      if (method === "POST" && this.isProjectDbSource(source)) {
        const tenant = conditions.find((condition) => condition.kind === "tenantEq");
        if (tenant) {
          const ref = parseResource(resource, source.schemas?.[0] ?? "modu_app");
          const model = this.loadModelSpecs().find((item) => item.table === ref.table);
          if (model && model.columns.some((column) => column.name === tenant.field)) {
            effectiveBody = { ...(effectiveBody ?? {}), [tenant.field]: tenant.value };
          }
        }
      }
      const result =
        this.isProjectDbSource(source)
          ? await this.queryProjectDb(
              source,
              resource,
              effectiveMethod,
              userQuery,
              effectiveMethod === "DELETE" ? undefined : effectiveBody,
              conditions,
              softDelete,
            )
          : await this.forward(source, resource, method, query, method === "DELETE" ? undefined : body);
      await this.recordWriteHistory(source, actor, resource, method, historyBefore, result.rows as Array<Record<string, unknown>> | undefined).catch((error: unknown) => {
        console.warn(`[modu-server] 数据代理变更历史写入失败（不阻塞写）：${error instanceof Error ? error.message : String(error)}`);
      });
      if (this.writeObserver && this.isProjectDbSource(source)) {
        const rows = (result.rows as Array<Record<string, unknown>> | undefined) ?? historyBefore;
        const action: "created" | "updated" | "deleted" = method === "POST" ? "created" : method === "DELETE" ? "deleted" : "updated";
        const events = rows
          .map((row) => ({ resource, rowId: row.id === undefined || row.id === null ? "" : String(row.id), action, values: row, actor }))
          .filter((event) => event.rowId !== "");
        if (events.length > 0) {
          await this.writeObserver(events).catch((error: unknown) => {
            console.warn(`[modu-server] 数据代理 record automation 执行失败（写已提交）：${error instanceof Error ? error.message : String(error)}`);
          });
        }
      }
      await this.deps.store.writeDataAccessLog({
        actor,
        action: method,
        dsId,
        resource,
        allowed: true,
        statusCode: result.statusCode,
        scope: conditions,
      });
      // 范围下推已在 queryProjectDb/forward 的 WHERE 里真正生效（读与写同一份 conditions）
      return { statusCode: result.statusCode, rows: result.rows };
    } catch (error) {
      if (!(error instanceof ProxyError)) {
        await this.deps.store.writeDataAccessLog({ actor, action: method, dsId, resource, allowed: false, statusCode: 500, reason: error instanceof Error ? error.message : String(error) });
      }
      throw error;
    }
  }
}

export class ProxyError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}
