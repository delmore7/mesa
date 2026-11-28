/**
 * 数据代理 Provider（server-runtime.md §3 消费面）。
 *
 * 与 postgrest/rest factory 同一 DataProvider 接口，但 HTTP 请求打
 * **server /api/data/:ds/:resource**（而不是直连数据源）——
 * 权限/ACL/字段裁剪/行级下推/租户注入/写审计全部由服务端执行（铁律 7）。
 *
 * server 地址与 JWT 的注入：`configureProxyServer({ serverUrl, getToken })`，
 * 由 workbench 启动时调用（server 地址来自 hub config 或 env）。
 */
import type { CrudFilter, DataProvider } from "@refinedev/core";

import { clearServerUnauthorized, markServerUnauthorized } from "../server/authState.ts";

let serverUrl = "";
let appId: string | null = null;
let getToken: () => string | undefined = () => undefined;

/**
 * `appId` 非空 = 同进程多应用（或已知应用实例）：请求走 `/api/app/<id>/data/...`；
 * 为空 = 单应用兼容（`/api/data/...`）。与 server 的 withApp 路由一一对应。
 */
export function configureProxyServer(config: { serverUrl: string; appId?: string | null; getToken?: () => string | undefined }): void {
  serverUrl = config.serverUrl.replace(/\/$/, "");
  appId = config.appId ?? null;
  if (config.getToken) getToken = config.getToken;
}

/** 数据前缀：单应用 `/api/data`，多应用 `/api/app/<id>/data` */
export function dataApiPrefix(): string {
  return appId ? `/api/app/${encodeURIComponent(appId)}/data` : "/api/data";
}

export function commandApiPrefix(): string {
  return appId ? `/api/app/${encodeURIComponent(appId)}/cmd` : "/api/cmd";
}

/** 应用级 API 前缀：单应用 `/api`，多应用 `/api/app/<id>`（prefs 等非数据端点用） */
export function appApiPrefix(): string {
  return appId ? `/api/app/${encodeURIComponent(appId)}` : "/api";
}

export function isProxyConfigured(): boolean {
  return serverUrl !== "";
}

async function proxyFetch(
  dsId: string,
  resource: string,
  method: string,
  query?: string,
  body?: unknown,
): Promise<{ statusCode: number; rows?: unknown[]; contentRange: string | null; nextCursor: string | null }> {
  const token = getToken();
  const headers: Record<string, string> = { accept: "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const url = `${serverUrl}${dataApiPrefix()}/${dsId}/${resource}${query ? `?${query}` : ""}`;
  const response = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (response.status === 401) {
    // 401 是「需要登录」，要能在外壳上看见（req-20261101-distributed-app-binding S1）
    markServerUnauthorized();
    throw new ProxyAuthError("认证过期或未认证");
  }
  clearServerUnauthorized();
  const text = await response.text();
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  const rows = Array.isArray(parsed) ? parsed : undefined;
  if (response.status >= 400) {
    const message = parsed !== null && typeof parsed === "object" && "error" in (parsed as Record<string, unknown>)
      ? String((parsed as Record<string, unknown>).error) : text.slice(0, 200);
    throw new ProxyError(response.status, message);
  }
  const contentRange = response.headers.get("content-range");
  /*
   * 游标头的三种状态原样带到上层（不要在出口处折叠）：
   *  **头不在** → `null`：这条通道（HTTP 上游）不发游标；
   *  **空串** → 服务端数过了，这一批**到底了**；
   *  **有值** → 下一页的游标。
   */
  const nextCursor = response.headers.has("x-modu-next-cursor") ? (response.headers.get("x-modu-next-cursor") ?? "") : null;
  return {
    statusCode: response.status,
    rows: rows ?? (parsed !== null && typeof parsed === "object" ? [parsed] : []),
    contentRange,
    nextCursor,
  };
}

export class ProxyError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}
export class ProxyAuthError extends ProxyError {
  constructor(message: string) { super(401, message); }
}

/*
 * ---------------------------------------------------------------------------
 * embed（关系读）的客户端形状（roadmap §4.4 · 任务 E）
 *
 * 服务端把「问了但不给」的关系按原因记在**行上**（`__permission_denied` /
 * `__scope_denied` / `__fk_missing` = 关系名数组），而单元格本身只剩 `null`。
 * 渲染时单元格只拿得到自己的值、拿不到行，标记不归位就会让「没权限看」和
 * 「本来没关联」塌成同一个 `—`。三态折叠是纲领级错误，所以线格式在本模块
 * 出口处一次性归位成单元格状态。
 *
 * 纯函数也放这里（而不是 ValueCell.tsx）：门禁要在 Node 下直接断言三态与文案，
 * 不能为了验证把 React/antd 拖进验证链。
 * ------------------------------------------------------------------------- */

/** 拒绝哨兵所在的键（`attachEmbedDenials` 写入，不是服务端回传的列） */
export const EMBED_DENIAL_KEY = "__embed_denied";

/** 行级标记 → 单元格上的原因 */
const DENIAL_MARKERS: ReadonlyArray<readonly [marker: string, reason: "permission" | "scope" | "missing"]> = [
  ["__permission_denied", "permission"],
  ["__scope_denied", "scope"],
  ["__fk_missing", "missing"],
];

/**
 * 三态文案口径（唯一来源，界面与门禁都读这里）：
 * 被拒**绝不**复用空串或「—」——「不给看」和「没有」是两件事。
 */
export const EMBED_CELL_TEXT = {
  denied: "无权限",
  missing: "关联不存在",
  unlinked: "—",
  unlabeled: "有关联",
} as const;

/**
 * 指标卡（DataStat）取不到数时的那句提示，写成纯函数是为了能在 Node 里直接断言文案
 * （`verify:agg` §9）；**页面那一屏另有门禁**：`verify:datastat:browser` 起发布物 + 真 chromium
 * 读实际渲染出来的那张卡（接错分支、数值位折成 0 都只在那一层才看得见）。
 *
 * 分两种，因为**原因的归属不同**：服务端明说「这条通道不做聚合」是能力边界
 * （roadmap §9.7 P1-3：`列(函数)` 只有自有库通道解释；真上游收到这句会把它读成**关系展开**，
 * 实测 PostgREST 14.16 回 400 PGRST200「找不到 sale 与 amount 之间的外键」，见 §9 的 P1-3 补录），
 * 其它失败是这次取数出了问题。判据用服务端返回的**码**而不是在页面里再查一遍数据源类型
 * ——「哪条通道能做什么」的裁判是代理，页面自己判通道就是第二份真相，代理放宽时界面不会跟着变。
 * 两种文案都留着「不是 0」：取数失败与「一行都没有」是三态里的不同状态。
 */
export const STAT_FAILURE_TEXT = {
  generic: "取数失败（不是 0）",
  channelUnsupported: "该数据源通道不支持服务端聚合（指标卡只在项目库通道出数）· 不是 0",
} as const;

export function statFailureText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return message.includes("AGGREGATE_UNSUPPORTED_UPSTREAM") ? STAT_FAILURE_TEXT.channelUnsupported : STAT_FAILURE_TEXT.generic;
}

/** 关系单元格的四种状态 */
export type EmbedCell =
  | { readonly kind: "linked"; readonly row: Record<string, unknown> }
  | { readonly kind: "denied"; readonly reason: "permission" | "scope" }
  | { readonly kind: "missing" }
  | { readonly kind: "unlinked" };

/** 线格式里的单元格值 → 单元格状态（`null` 到此已是真·无关联：被拒的已被换成哨兵对象） */
export function readEmbedCell(value: Record<string, unknown> | null | undefined): EmbedCell {
  if (value === null || value === undefined) return { kind: "unlinked" };
  const denial = value[EMBED_DENIAL_KEY];
  if (denial === "permission" || denial === "scope") return { kind: "denied", reason: denial };
  if (denial === "missing") return { kind: "missing" };
  return { kind: "linked", row: value };
}

/** 关系单元格显示什么名字：embed 只回请求的列，没有「目标 label 列」的元数据，按可猜顺序取标量 */
export function relatedLabel(row: Record<string, unknown>): string | null {
  const scalars = Object.entries(row).filter(
    ([key, value]) => key !== EMBED_DENIAL_KEY && value !== null && typeof value !== "object",
  );
  const preferred =
    scalars.find(([key]) => key === "name" || key === "title" || key === "label" || key === "full_name") ??
    scalars.find(([key]) => !key.endsWith("_id")) ??
    scalars[0];
  return preferred === undefined ? null : String(preferred[1]);
}

/**
 * 行级拒绝标记归位到对应关系键（拿到 rows 后调用一次，返回同一个数组）。
 * 已有值的关系键不覆盖：命中就是对象，被拒才是 `null`。
 */
export function attachEmbedDenials(rows: unknown[]): unknown[] {
  for (const value of rows) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
    const row = value as Record<string, unknown>;
    for (const [marker, reason] of DENIAL_MARKERS) {
      const relations = row[marker];
      if (!Array.isArray(relations)) continue;
      for (const relation of relations) {
        if (typeof relation !== "string") continue;
        if (row[relation] === null || row[relation] === undefined) {
          row[relation] = { [EMBED_DENIAL_KEY]: reason };
        }
      }
    }
  }
  return rows;
}

/** 服务端认识的计数口径（`?count=` 控制键；写错就是 400，所以客户端也不发明第四个） */
const COUNT_MODES = new Set(["exact", "planned", "estimated"]);

/**
 * `Content-Range: <start>-<end>/<total>` → 总数，**未知返回 null**。
 *
 * 为什么不折成 `rows.length`（F2 的原错）：那一折就把两种不同的事说成同一件——
 * 「服务端数过是 6000 行」和「这一页给了 20 行」都变成 `20`，分页器于是永远只显示
 * 一页，而且显示得很有把握。星号（问了但估不出来）与缺头（没问）同样是 null：
 * 对界面而言两者都是「不知道」，区别只在要不要向人解释为什么不知道。
 */
export function totalFromContentRange(contentRange: string | null | undefined): number | null {
  if (!contentRange) return null;
  const separator = contentRange.lastIndexOf("/");
  if (separator < 0) return null;
  const raw = contentRange.slice(separator + 1).trim();
  if (raw === "" || raw === "*") return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * 页面 `where` / `filter` → server 查询串（PostgREST 方言）。
 *
 * 这是**唯一**把 CrudFilter 翻成 URL 参数的地方：runtime 只产出 refine 词表，
 * server 只认 PostgREST 算子；两边中间的翻译必须单点，否则「页面支持 contains、
 * 代理忘了映射」会变成静默等值（比报错更危险）。
 *
 * 约束：`in` 的 v1 值不接受逗号/双引号——server 的 in 列表按顶层逗号切分，
 * 静默切错会查错行；明确拒绝，等后续做转义再放开。
 */
export function filtersToQuery(filters: CrudFilter[] | undefined): URLSearchParams {
  const query = new URLSearchParams();
  /** field → 条件片段（`eq.x` / `in.(...)` / `is.null`）；同字段多个条件合并进 and 组 */
  const groups = new Map<string, string[]>();
  for (const filter of filters ?? []) {
    if (!("field" in filter)) continue;
    const field = String(filter.field);
    const value = filter.value;
    // refine 的算子是 `ne`；少量调用方会写 `neq`（server 同名算子），两者都收。
    const operator = String(filter.operator);
    let term: string;
    switch (operator) {
      case "eq":
        term = `eq.${String(value)}`;
        break;
      case "ne":
      case "neq":
        term = `neq.${String(value)}`;
        break;
      case "gt":
      case "gte":
      case "lt":
      case "lte":
        term = `${operator}.${String(value)}`;
        break;
      case "in": {
        if (!Array.isArray(value) || value.length === 0) {
          throw new Error(`过滤算子 in 需要非空数组：${field}`);
        }
        const list = value.map((item) => String(item));
        if (list.some((item) => item.includes(",") || item.includes('"'))) {
          throw new Error(`过滤算子 in 的值不能包含逗号或双引号：${field}`);
        }
        term = `in.(${list.join(",")})`;
        break;
      }
      case "contains":
        term = `ilike.%${String(value)}%`;
        break;
      case "startswith":
        term = `ilike.${String(value)}%`;
        break;
      case "null":
        term = "is.null";
        break;
      default:
        throw new Error(`不支持的过滤算子：${operator}（支持 eq/ne/gt/gte/lt/lte/in/contains/startswith/isNull）`);
    }
    const list = groups.get(field) ?? [];
    list.push(term);
    groups.set(field, list);
  }

  const andTerms: string[] = [];
  for (const [field, terms] of groups) {
    if (terms.length === 1) {
      const term = terms[0]!;
      // eq 保持裸值（向后兼容；server 把裸值当 eq）
      query.append(field, term.startsWith("eq.") ? term.slice(3) : term);
      continue;
    }
    for (const term of terms) andTerms.push(`${field}.${term}`);
  }
  if (andTerms.length > 0) query.append("and", `(${andTerms.join(",")})`);
  return query;
}

export function createProxyDataProvider(dsId: string): DataProvider {
  return {
    getList: async ({ resource, pagination, filters, sorters, meta }) => {
      const query = new URLSearchParams();
      /*
       * 游标与 `range` 互斥（服务端 PAGING_CONFLICT）：`meta.cursor` 存在时这一页
       * 是「接着上一批走」，不是「第 N 页」，所以不再发 range。
       * 总数照旧可问（`count=`）：游标只改「取哪些行」，不改「符合条件的一共多少行」。
       */
      const cursor = typeof meta?.cursor === "string" && meta.cursor !== "" ? meta.cursor : undefined;
      if (pagination?.mode === "server") {
        if (cursor === undefined) {
          query.set("range", JSON.stringify([
            ((pagination.currentPage ?? 1) - 1) * (pagination.pageSize ?? 25),
            (pagination.currentPage ?? 1) * (pagination.pageSize ?? 25) - 1,
          ]));
        } else {
          /*
           * 游标请求也要带页大小：`range` 里的「每页多少行」在这里换成 `limit`。
           * 不带就落到服务端的缺省上限（一次拉几千行），「小页翻页」变成「一次搬完」。
           */
          query.set("cursor", cursor);
          query.set("limit", String(pagination.pageSize ?? 25));
        }
        /*
         * 服务端分页一定要问总数，否则分页器画不出来（不问 = 服务端不数，见 §5.1）。
         * 默认 `exact`：只有数过的总数才是敢让人点第 20 页的数。页面可用
         * `meta.count = "planned" | "estimated"` 显式降级（大表、只要个量级），
         * 降级后估不出来时总数位是星号 → `total = null` → 界面显示「共 ? 条」。
         */
        const requested = typeof meta?.count === "string" ? meta.count : undefined;
        query.set("count", requested && COUNT_MODES.has(requested) ? requested : "exact");
      }
      for (const [field, value] of filtersToQuery(filters)) query.append(field, value);
      /*
       * join filter v1：`relation:field:op:value`，服务端编译成 EXISTS。
       * 值里的数组用逗号连接（in 语义），isNull 留空；编码交给 URLSearchParams。
       */
      const relationFilters = (meta as { relationFilters?: unknown } | undefined)?.relationFilters;
      if (Array.isArray(relationFilters)) {
        for (const item of relationFilters) {
          if (!item || typeof item !== "object") continue;
          const entry = item as { relation?: unknown; field?: unknown; op?: unknown; value?: unknown };
          if (typeof entry.relation !== "string" || typeof entry.field !== "string" || typeof entry.op !== "string") continue;
          const value = Array.isArray(entry.value) ? entry.value.map(String).join(",") : entry.value === null || entry.value === undefined ? "" : String(entry.value);
          query.append("rel", `${entry.relation}:${entry.field}:${entry.op}:${value}`);
        }
      }
      const flatJoins = (meta as { flatJoins?: unknown } | undefined)?.flatJoins;
      if (Array.isArray(flatJoins)) {
        for (const item of flatJoins) {
          if (!item || typeof item !== "object") continue;
          const entry = item as { relation?: unknown; field?: unknown; as?: unknown };
          if (typeof entry.relation !== "string" || typeof entry.field !== "string") continue;
          const as = typeof entry.as === "string" && entry.as !== "" ? entry.as : `${entry.relation}_${entry.field}`;
          query.append("flat", `${entry.relation}:${entry.field}:${as}`);
        }
      }
      const relationSorts = (meta as { relationSorts?: unknown } | undefined)?.relationSorts;
      if (Array.isArray(relationSorts)) {
        for (const item of relationSorts) {
          if (!item || typeof item !== "object") continue;
          const entry = item as { relation?: unknown; field?: unknown; order?: unknown };
          if (typeof entry.relation !== "string" || typeof entry.field !== "string") continue;
          const order = entry.order === "desc" ? "desc" : "asc";
          query.append("relorder", `${entry.relation}:${entry.field}:${order}`);
        }
      }
      for (const sorter of sorters ?? []) {
        if ("field" in sorter) query.set("order", `${sorter.field}:${sorter.order ?? "asc"}`);
      }
      /*
       * select 原样透传：`department(name)` 这类关系展开语法由服务端解析（任务 D），
       * 这里只做参数编排、不解析语义——关系能不能展开是授权问题，不是客户端问题。
       */
      if (meta?.select) query.set("select", String(meta.select));
      /* 分组顺序：服务端把 select 里的聚合改成「列_函数」并 group by；只有本机项目库解释它 */
      if (meta?.group) query.set("group", String(meta.group));
      const result = await proxyFetch(dsId, String(resource), "GET", query.toString());
      /*
       * 总数只从 `Content-Range` 取。当前页行数**不是**总数：`range` 是「这一页要哪些行」，
       * 拿它当总数等于告诉用户「一共就这么多」，而后面还有 19 页。
       */
      const total = totalFromContentRange(result.contentRange);
      return { data: attachEmbedDenials(result.rows ?? []), total, nextCursor: result.nextCursor } as never;
    },
    getOne: async ({ resource, id }) => {
      const result = await proxyFetch(dsId, String(resource), "GET", `id=eq.${encodeURIComponent(String(id))}`);
      const row = result.rows?.[0];
      if (!row) throw new Error(`记录不存在：${resource}#${String(id)}`);
      return { data: row } as never;
    },
    create: async ({ resource, variables }) => {
      const result = await proxyFetch(dsId, String(resource), "POST", undefined, variables);
      return { data: result.rows?.[0] ?? (variables as Record<string, unknown>) } as never;
    },
    update: async ({ resource, id, variables, meta }) => {
      /*
       * 页面级乐观锁（v2.11 ⑤）的上行通道：`meta.expectedVersion` 由写运行时
       * （spec/runtime.ts）从**行自带的 version** 取出后注入，永远不是用户输入。
       * 这里只做传输编排——缺省时**不补参数**：「声明了乐观锁却没带版本怎么办」
       * 的裁判在服务端写网关（422 VERSION_REQUIRED，单一裁判，铁律 7），
       * 客户端不发明第二套语义、也不静默降级成盲写。
       */
      const expected = typeof meta?.expectedVersion === "number" && Number.isInteger(meta.expectedVersion) ? meta.expectedVersion : undefined;
      const query = `id=eq.${encodeURIComponent(String(id))}${expected === undefined ? "" : `&expected_version=${encodeURIComponent(String(expected))}`}`;
      const result = await proxyFetch(dsId, String(resource), "PATCH", query, variables);
      return { data: result.rows?.[0] ?? (variables as Record<string, unknown>) } as never;
    },
    deleteOne: async ({ resource, id }) => {
      await proxyFetch(dsId, String(resource), "DELETE", `id=eq.${encodeURIComponent(String(id))}`);
      return { data: { id } as Record<string, unknown> } as never;
    },
    getApiUrl: () => serverUrl,
    custom: async ({ url, method, payload }) => {
      const dsMatch = url.match(/^([^/]+)\/(.*)$/);
      if (!dsMatch) throw new Error(`custom url 格式：:dsId/:resource`);
      const result = await proxyFetch(dsMatch[1]!, dsMatch[2]!, method ?? "GET", undefined, payload);
      return { data: result.rows } as never;
    },
  };
}
