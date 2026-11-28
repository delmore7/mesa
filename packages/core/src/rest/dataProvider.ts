/**
 * REST DataProvider（只读）。
 *
 * 与 `@refinedev/simple-rest` **相同的线上约定**，所以已有的 simple-rest 后端可以直接对接：
 *   getList : GET {baseUrl}/{resource}?current=1&pageSize=10&_sort=id&_order=desc&{field}={value}
 *             期望 `{ data: [...], total: n }`；若返回数组，则从 `x-total-count` 头取 total
 *   getOne  : GET {baseUrl}/{resource}/{id}      期望 `{ data: {...} }` 或裸对象
 *   getMany : GET {baseUrl}/{resource}?id=1&id=2
 *
 * 想换成官方包只需在 shell 里改一行（见 docs/handbook.md「换成官方 REST provider」）：
 *   registerProviderFactory("rest", { buildProvider: (d) => withReadOnlyGuard(simpleRestDataProvider(d.baseUrl)) })
 *
 * 铁律 2：只允许 GET/HEAD；写方法一律抛 ReadOnlyViolationError（在发请求之前就拦下）。
 */
import type { CrudFilter, CrudSort, DataProvider, GetListParams, GetManyParams, GetOneParams } from "@refinedev/core";

import { ReadOnlyViolationError } from "../postgrest/http.ts";
import type { RestPaginationStyle, RestResponseShape } from "../datasources/types.ts";
import { withWriteGuard } from "../datasources/writeGate.ts";

export interface RestProviderOptions {
  baseUrl: string;
  /** 数据源 id：用于把资源 id（`crm:posts`）还原成真实路径（`/posts`） */
  dataSourceId?: string;
  /** 响应形态（默认 simple-rest） */
  responseShape?: RestResponseShape;
  /** 分页参数风格（默认 page-pageSize，即 simple-rest 的 current/pageSize） */
  paginationStyle?: RestPaginationStyle;
  /** 资源路径前缀（如 "v1"） */
  pathPrefix?: string;
  /** 运行时解析出的请求头（如 Authorization），不含明文存储的凭据 */
  headers?: Record<string, string>;
  /** 每请求解析请求头（支持 tokenEndpoint 的申请与过期刷新） */
  getHeaders?: () => Promise<Record<string, string>>;
  /** 仅用于错误信息与日志 */
  label?: string;
}

/** 把 refine 的 filter 映射成 simple-rest 的查询串 */
function filterToQuery(filters?: CrudFilter[]): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  const walk = (list: CrudFilter[]): void => {
    for (const filter of list) {
      if (!("field" in filter) || !filter.field) continue;
      const value = filter.value;
      const operator = filter.operator ?? "eq";
      if (value === undefined || value === null || value === "") continue;
      switch (operator) {
        case "eq":
          pairs.push([filter.field, String(value)]);
          break;
        case "ne":
          pairs.push([`${filter.field}_ne`, String(value)]);
          break;
        case "gt":
        case "gte":
        case "lt":
        case "lte":
          pairs.push([`${filter.field}_${operator}`, String(value)]);
          break;
        case "contains":
        case "containss":
          pairs.push([`${filter.field}_like`, String(value)]);
          break;
        case "startswith":
          pairs.push([`${filter.field}_like`, `${String(value)}%`]);
          break;
        case "in":
          if (Array.isArray(value)) for (const item of value) pairs.push([filter.field, String(item)]);
          break;
        default:
          // between/nbetween/null 等没有通用约定，忽略（避免发出后端不认识的参数）
          break;
      }
    }
  };
  walk(filters ?? []);
  return pairs;
}

function sorterToQuery(sorters?: CrudSort[]): Array<[string, string]> {
  const pairs: Array<[string, string]> = [];
  for (const sorter of sorters ?? []) {
    pairs.push(["_sort", sorter.field]);
    pairs.push(["_order", sorter.order]);
  }
  return pairs;
}

export function createRestDataProvider(options: RestProviderOptions): DataProvider {
  const base = options.baseUrl.replace(/\/+$/, "");

  /**
   * 资源 id → 请求路径。
   * refine 侧的资源名可能是 `crm:posts`（数据源前缀 + 资源名），真实接口路径只有 `/posts`；
   * 资源名里的 `:` 一律视为数据源前缀（REST 路径里不该出现冒号），支持子路径（`v1/posts`）。
   */
  const pathOf = (resource: string): string => {
    const colon = resource.indexOf(":");
    const body = colon > 0 ? resource.slice(colon + 1) : resource;
    const prefix = options.dataSourceId ? `${options.dataSourceId}:` : "";
    const clean = prefix && resource.startsWith(prefix) ? resource.slice(prefix.length) : body;
    const base = options.pathPrefix ? `${options.pathPrefix.replace(/^\/+|\/+$/g, "")}/` : "";
    return `/${base}${clean.split("/").map((segment) => encodeURIComponent(segment)).join("/")}`;
  };

  /** 按分页风格生成参数（DRF 常用 page/page_size；FastAPI 常用 skip/limit） */
  const paginationQuery = (currentPage: number, pageSize: number): Array<[string, string]> => {
    switch (options.paginationStyle) {
      case "page-size":
        return [
          ["page", String(currentPage)],
          ["page_size", String(pageSize)],
        ];
      case "skip-limit":
        return [
          ["skip", String((currentPage - 1) * pageSize)],
          ["limit", String(pageSize)],
        ];
      default:
        return [
          ["current", String(currentPage)],
          ["pageSize", String(pageSize)],
        ];
    }
  };

  /** 按响应形态取出行与总数 */
  const shapeOf = (body: unknown, response: Response): { rows: unknown[]; total: number } => {
    const shape = options.responseShape ?? "simple-rest";
    const headerTotal = Number(response.headers.get("x-total-count"));
    const hasHeaderTotal = Number.isFinite(headerTotal);
    const asRows = (value: unknown): unknown[] | undefined => (Array.isArray(value) ? value : undefined);
    const asNumber = (value: unknown): number | undefined => {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : undefined;
    };

    if (Array.isArray(body)) {
      return { rows: body, total: hasHeaderTotal ? headerTotal : body.length };
    }

    const record = (body ?? {}) as Record<string, unknown>;
    const rowsKey = shape === "drf" ? "results" : shape === "fastapi" ? "items" : "data";
    const rows = asRows(record[rowsKey]) ?? [];
    const total =
      asNumber(record.total) ?? asNumber(record.count) ?? (hasHeaderTotal ? headerTotal : rows.length);
    return { rows, total };
  };

  /** 铁律 2：只允许 GET/HEAD，写在发请求之前就拦下 */
  const guard = (method: string, url: string): void => {
    if (method !== "GET" && method !== "HEAD") {
      throw new ReadOnlyViolationError(`${method} ${url}（平台只读）`);
    }
  };

  const request = async (path: string, query: Array<[string, string]> = []): Promise<Response> => {
    // 浏览器里用当前 origin 兜底相对 baseUrl；Node（MCP datasource_test / CLI）没有
    // window，退到 http://localhost 仅作 URL 解析基（base 是绝对地址时无影响）。
    const origin = typeof window !== "undefined" ? window.location.origin : "http://localhost";
    const url = new URL(`${base}${path}`, origin);
    for (const [key, value] of query) url.searchParams.append(key, value);
    const target = url.toString();
    guard("GET", target);
    const dynamic = options.getHeaders ? await options.getHeaders() : {};
    return fetch(target, {
      method: "GET",
      headers: { Accept: "application/json", ...(options.headers ?? {}), ...dynamic },
      credentials: "omit",
    });
  };

  const parseList = async (response: Response): Promise<{ data: unknown[]; total: number }> => {
    if (!response.ok) {
      // 尽量把后端返回的错误说明带出来（DRF/simplejwt 会放在 detail/message 里）
      const text = await response.text();
      let detail = text.slice(0, 300);
      try {
        const body = JSON.parse(text) as { detail?: unknown; message?: unknown; code?: unknown };
        detail = [body.code, body.detail ?? body.message].filter(Boolean).join(" ") || detail;
      } catch {
        /* 保留原文 */
      }
      throw new Error(`HTTP ${response.status} ${response.statusText}${detail ? `：${detail}` : ""}`);
    }
    const body = (await response.json()) as unknown;
    const { rows, total } = shapeOf(body, response);
    return { data: rows, total };
  };

  // 第 1 层拦截收成 withWriteGuard 单源（六个写方法 stub 不再手抄）；request() 里的
  // GET-only 检查是第 2 层拦截（fetch 前），两层都保留（铁律 2 的纵深不变）。
  return withWriteGuard(
    {
      getApiUrl: () => base,

      async getList<TData>(params: GetListParams) {
        const query: Array<[string, string]> = [
          ...paginationQuery(params.pagination?.currentPage ?? 1, params.pagination?.pageSize ?? 20),
          ...sorterToQuery(params.sorters),
          ...filterToQuery(params.filters),
        ];
        const response = await request(pathOf(params.resource), query);
        const { data, total } = await parseList(response);
        return { data: data as TData[], total };
      },

      async getOne<TData>(params: GetOneParams) {
        const response = await request(`${pathOf(params.resource)}/${encodeURIComponent(String(params.id))}`);
        if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
        const body = (await response.json()) as unknown;
        const data =
          (body as { data?: unknown })?.data ??
          (body as { result?: unknown })?.result ??
          body;
        return { data: data as TData };
      },

      async getMany<TData>(params: GetManyParams) {
        const query: Array<[string, string]> = params.ids.map((id) => ["id", String(id)]);
        const response = await request(pathOf(params.resource), query);
        const { data } = await parseList(response);
        return { data: data as TData[] };
      },
    } as DataProvider,
    {
      writable: false, // rest kind 永不在 WRITABLE_DATA_SOURCE_KINDS 内
      deny: (action) => new ReadOnlyViolationError(`${action}（数据源 ${options.label ?? base} 只读）`),
    },
  );
}
