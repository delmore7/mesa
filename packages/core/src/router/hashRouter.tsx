/**
 * 极简 hash 路由（不引入 react-router）：
 *  - 提供 refine 需要的 RouterProvider（go / back / parse / Link）
 *  - 提供 app 自己的 useHashLocation() 订阅
 *
 * 路由语法：
 *   #/                              首页
 *   #/pages/{id}                    已发布的 spec 页面（workbench 渲染）
 *   #/system[/{code}]               项目自带的系统管理骨架（用户/角色/菜单/字典）
 *   #/org                           组织架构（只读）
 *   #/account                       我的（只读）
 *   #/{schema}.{table}              列表
 *   #/{schema}.{table}/create       新建
 *   #/{schema}.{table}/show/{id}    详情
 *   #/{schema}.{table}/edit/{id}    编辑
 *
 * 这里曾列过 `#/explorer`（结构浏览器）、`#/builder`（低码工作台）、`#/playground`（查询台）
 * 三条 —— 它们随配置台一起在 2026-11-01 删除，路由表里从来没有对应的渲染分支。
 * 路由注释写着一个走不到的地方，比不写更难查：照着注释敲 URL 的人会以为是自己敲错了。
 *
 * 列表页可分享查询参数：?f=列:操作符:值（可重复）、sort=列:desc、page=2、size=20
 */
import { useSyncExternalStore, type PropsWithChildren, type ReactElement } from "react";
import type {
  Action,
  CrudFilter,
  CrudOperators,
  CrudSort,
  ParseResponse,
  RouterProvider,
} from "@refinedev/core";

import { resourceStore } from "../lowcode/resourceStore.ts";

export interface HashLocation {
  /** 以 / 开头、不含 query */
  pathname: string;
  segments: string[];
  query: URLSearchParams;
  /** 原始 hash（不含 #） */
  raw: string;
}

const KNOWN_ACTIONS: Action[] = ["list", "create", "edit", "show", "clone"];

export function parseHash(hash: string = window.location.hash): HashLocation {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  const queryIndex = raw.indexOf("?");
  const pathPart = queryIndex >= 0 ? raw.slice(0, queryIndex) : raw;
  const queryPart = queryIndex >= 0 ? raw.slice(queryIndex + 1) : "";
  const pathname = pathPart.startsWith("/") ? pathPart : `/${pathPart}`;
  const segments = pathname.split("/").filter(Boolean).map(decodeSegment);
  return { pathname, segments, query: new URLSearchParams(queryPart), raw };
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function buildHref(to: string, query?: Record<string, unknown>): string {
  if (/^https?:\/\//i.test(to)) return to;
  const clean = to.startsWith("#") ? to.slice(1) : to;
  const withSlash = clean.startsWith("/") ? clean : `/${clean}`;
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) value.forEach((item) => search.append(key, String(item)));
    else search.append(key, String(value));
  }
  const queryString = search.toString();
  return `#${withSlash}${queryString ? `?${queryString}` : ""}`;
}

// ---------------------------------------------------------------- location store

let currentHash = typeof window === "undefined" ? "" : window.location.hash;
let currentLocation = parseHash(currentHash);
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function refresh(): void {
  const next = window.location.hash;
  if (next === currentHash) return;
  currentHash = next;
  currentLocation = parseHash(next);
  notify();
}

if (typeof window !== "undefined") {
  window.addEventListener("hashchange", refresh);
  if (!window.location.hash) {
    window.history.replaceState(null, "", "#/");
    currentHash = "#/";
    currentLocation = parseHash(currentHash);
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): HashLocation {
  return currentLocation;
}

export function useHashLocation(): HashLocation {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * 资源页的 URL 前缀：默认 `/{resource}`；若当前地址命中了该资源的自定义路由别名
 * （`ResourceConfig.route`），则沿用别名，保证地址栏稳定、不被改写回 schema.table。
 */
export function useResourceBasePath(resource: string): string {
  const location = useHashLocation();
  const current = location.segments[0];
  if (current && current !== resource && resourceStore.findByRoute(current)?.id === resource) {
    return `/${current}`;
  }
  return `/${resource}`;
}

/** 真正执行跳转（支持 query 与 replace） */
export function applyHref(href: string, options?: { replace?: boolean }): void {
  if (/^https?:\/\//i.test(href)) {
    window.location.href = href;
    return;
  }
  const target = href.startsWith("#") ? href : `#${href}`;
  if (options?.replace) {
    window.history.replaceState(null, "", target);
    currentHash = target;
    currentLocation = parseHash(target);
    notify();
    return;
  }
  window.location.hash = target.slice(1);
}

export function navigate(to: string, options?: { replace?: boolean }): void {
  applyHref(buildHref(to), options);
}

// ---------------------------------------------------------------- 查询参数 <-> refine

/** `f=plant_name:contains:潮南` -> CrudFilter */
export function parseFilterParam(value: string): CrudFilter | null {
  const parts = value.split(":");
  if (parts.length < 3) return null;
  const [field, operator, ...rest] = parts;
  if (!field || !operator) return null;
  const rawValue = rest.join(":");
  return {
    field,
    operator: operator as Exclude<CrudOperators, "or" | "and">,
    value: rawValue === "null" ? true : rawValue,
  };
}

export function encodeFilterParam(filter: CrudFilter): string | null {
  if (!("field" in filter) || !filter.field) return null;
  return `${filter.field}:${filter.operator}:${String(filter.value ?? "")}`;
}

/** `sort=id:desc` -> CrudSort */
export function parseSortParam(value: string): CrudSort | null {
  const [field, order] = value.split(":");
  if (!field) return null;
  return { field, order: order === "desc" ? "desc" : "asc" };
}

export interface ListQueryState {
  filters: CrudFilter[];
  sorters: CrudSort[];
  currentPage?: number;
  pageSize?: number;
}

export function readListQuery(location: HashLocation): ListQueryState {
  const filters = location.query
    .getAll("f")
    .map(parseFilterParam)
    .filter((filter): filter is CrudFilter => filter !== null);
  const sorters = location.query
    .getAll("sort")
    .map(parseSortParam)
    .filter((sorter): sorter is CrudSort => sorter !== null);
  const page = Number.parseInt(location.query.get("page") ?? "", 10);
  const size = Number.parseInt(location.query.get("size") ?? "", 10);
  return {
    filters,
    sorters,
    currentPage: Number.isFinite(page) && page > 0 ? page : undefined,
    pageSize: Number.isFinite(size) && size > 0 ? size : undefined,
  };
}

/** 用列表状态生成 href（保留其它参数） */
export function buildListHref(
  base: string,
  state: { filters?: CrudFilter[]; sorters?: CrudSort[]; page?: number; size?: number },
): string {
  const search = new URLSearchParams();
  for (const filter of state.filters ?? []) {
    const encoded = encodeFilterParam(filter);
    if (encoded) search.append("f", encoded);
  }
  for (const sorter of state.sorters ?? []) {
    search.append("sort", `${sorter.field}:${sorter.order}`);
  }
  if (state.page && state.page > 1) search.set("page", String(state.page));
  if (state.size) search.set("size", String(state.size));
  const queryString = search.toString();
  return `#${base}${queryString ? `?${queryString}` : ""}`;
}

// ---------------------------------------------------------------- refine RouterProvider

function parseRoute(): ParseResponse {
  const location = parseHash();
  const [first, second, third] = location.segments;

  // 资源路由：`schema.table`，或低码配置里定义的路由别名（config.route）
  const resourceId = first?.includes(".")
    ? first
    : first
      ? resourceStore.findByRoute(first)?.id
      : undefined;

  if (resourceId) {
    const config = resourceStore.get(resourceId);
    const action: Action =
      second && (KNOWN_ACTIONS as string[]).includes(second) ? (second as Action) : "list";
    const id = action === "list" || action === "create" ? undefined : third;
    const listQuery = readListQuery(location);
    return {
      resource: {
        name: resourceId,
        list: `/${first}`,
        create: `/${first}/create`,
        edit: `/${first}/edit/:id`,
        show: `/${first}/show/:id`,
        clone: `/${first}/clone/:id`,
        meta: {
          label: config?.label ?? resourceId,
          icon: config?.icon,
          group: config?.group,
        },
      },
      action,
      id,
      pathname: location.pathname,
      params: {
        filters: listQuery.filters,
        sorters: listQuery.sorters,
        currentPage: listQuery.currentPage,
        pageSize: listQuery.pageSize,
        segments: location.segments,
        query: Object.fromEntries(location.query.entries()),
      },
    };
  }

  return {
    pathname: location.pathname,
    params: { segments: location.segments, query: Object.fromEntries(location.query.entries()) },
  };
}

function HashLink({ to, children, ...rest }: PropsWithChildren<{ to: string }>): ReactElement {
  const href = buildHref(to);
  return (
    <a
      href={href}
      onClick={(event) => {
        event.preventDefault();
        applyHref(href);
      }}
      {...(rest as Record<string, unknown>)}
    >
      {children}
    </a>
  );
}

export const hashRouterProvider: RouterProvider = {
  go: () => (config) => {
    const href = buildHref(config.to ?? "/", config.query);
    applyHref(href, { replace: config.type === "replace" });
    return href;
  },
  back: () => () => {
    window.history.back();
  },
  parse: () => () => parseRoute(),
  Link: HashLink as RouterProvider["Link"],
};
