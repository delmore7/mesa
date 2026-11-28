/**
 * 数据源配置的持久化（本地数据库，铁律 1）。
 *
 * 默认数据源由 .env 播种（id 固定为 "pg"），保证"开箱即用"；
 * 其余数据源由用户在「数据源」页面可视化添加，运行时增删改都不需要重新构建。
 */
import { useSyncExternalStore } from "react";

import { getConfigSource } from "../config/configSource.ts";
import type { DataSourceDescriptor } from "./types.ts";

export const DEFAULT_DATA_SOURCE_ID = "pglite";

/**
 * 默认数据源 = 项目自有 PGlite（server-runtime.md §4：每个项目一个 PGlite 库）。
 * kind=pglite（铁律 2 v2.5）：真 PGlite 实现，业务表在 modu_app schema、由项目模型迁移生成。
 * PostgREST/REST 是**外部数据源**，由实施在「数据源」页面显式添加——不再从 .env 自动播种。
 */
function seedDefault(): DataSourceDescriptor {
  return {
    id: DEFAULT_DATA_SOURCE_ID,
    kind: "pglite",
    label: "项目数据源（PGlite）",
    baseUrl: "",
    schemas: [],
    readOnly: false,
    enabled: true,
    isDefault: true,
    description: "项目自有 PGlite 数据源（内建，不可删除）；外部数据源（PostgREST/REST）请在此页面显式添加。",
  };
}

function normalize(list: DataSourceDescriptor[]): DataSourceDescriptor[] {
  const seen = new Set<string>();
  const result: DataSourceDescriptor[] = [];
  let defaultId = "";

  for (const item of list) {
    const id = String(item.id ?? "").trim();
    if (!id || seen.has(id)) continue;
    // 一次性迁移：清除旧自动播种的 PostgREST 默认源（id "pg"，已由 pglite 替代）
    if (id === "pg" && item.kind === "postgrest" && item.isDefault === true) continue;
    seen.add(id);
    const descriptor: DataSourceDescriptor = {
      id,
      kind: item.kind ?? "postgrest",
      label: item.label?.trim() || id,
      baseUrl: item.baseUrl ?? "",
      schemas: Array.isArray(item.schemas) ? item.schemas.map(String) : [],
      resources: Array.isArray(item.resources) ? item.resources.map(String).filter(Boolean) : [],
      probeResource: item.probeResource ? String(item.probeResource) : undefined,
      apiKeyRef: item.apiKeyRef ? String(item.apiKeyRef) : undefined,
      authFlow: item.authFlow ?? (item.apiKeyRef || item.authRef ? "env" : "none"),
      tokenEndpoint: item.tokenEndpoint ? String(item.tokenEndpoint) : undefined,
      tokenMethod: item.tokenMethod === "GET" ? "GET" : item.tokenMethod === "POST" ? "POST" : undefined,
      tokenBody: item.tokenBody ? String(item.tokenBody) : undefined,
      tokenHeaders: item.tokenHeaders && typeof item.tokenHeaders === "object" ? item.tokenHeaders : undefined,
      tokenField: item.tokenField ? String(item.tokenField) : undefined,
      tokenTtlSeconds: Number.isFinite(Number(item.tokenTtlSeconds)) ? Number(item.tokenTtlSeconds) : undefined,
      allowCrossOriginAuth: item.allowCrossOriginAuth === true,
      authHeaderName: item.authHeaderName ? String(item.authHeaderName) : undefined,
      authScheme: item.authScheme === undefined ? undefined : String(item.authScheme),
      responseShape: item.responseShape ?? "simple-rest",
      paginationStyle: item.paginationStyle ?? "page-pageSize",
      pathPrefix: item.pathPrefix ? String(item.pathPrefix).replace(/^\/+|\/+$/g, "") : undefined,
      readOnly: item.readOnly !== false,
      enabled: item.enabled !== false,
      description: item.description,
      authRef: item.authRef,
      isDefault: false,
      useAppProxy: item.useAppProxy !== false,
      exposeToApps: Array.isArray(item.exposeToApps) ? item.exposeToApps.map(String) : undefined,
    };
    if (item.isDefault && !defaultId) defaultId = id;
    result.push(descriptor);
  }

  // 必须且只能有一个默认数据源
  if (!defaultId) {
    const fallback = result.find((item) => item.id === DEFAULT_DATA_SOURCE_ID) ?? result[0];
    defaultId = fallback?.id ?? DEFAULT_DATA_SOURCE_ID;
  }
  for (const item of result) item.isDefault = item.id === defaultId;

  if (result.length === 0) result.push(seedDefault());
  return result;
}

class DataSourceStore {
  private state: DataSourceDescriptor[] = [seedDefault()];
  private listeners = new Set<() => void>();

  private read(): DataSourceDescriptor[] {
    const parsed = getConfigSource().read<unknown>("datasources");
    if (!Array.isArray(parsed) || parsed.length === 0) return [seedDefault()];
    return normalize(parsed as DataSourceDescriptor[]);
  }

  /** 启动水合（React 渲染前调用） */
  hydrate(): void {
    this.state = this.read();
    this.emit();
  }

  private persist(): void {
    getConfigSource().write("datasources", this.state);
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  getSnapshot = (): DataSourceDescriptor[] => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  list(): DataSourceDescriptor[] {
    return this.state;
  }

  enabled(): DataSourceDescriptor[] {
    return this.state.filter((item) => item.enabled);
  }

  get(id: string | undefined): DataSourceDescriptor | undefined {
    if (!id) return this.default();
    return this.state.find((item) => item.id === id);
  }

  default(): DataSourceDescriptor {
    return this.state.find((item) => item.isDefault) ?? this.state[0] ?? seedDefault();
  }

  defaultId(): string {
    return this.default().id;
  }

  upsert(descriptor: DataSourceDescriptor): void {
    const next = [...this.state];
    const index = next.findIndex((item) => item.id === descriptor.id);
    if (index >= 0) next[index] = { ...next[index], ...descriptor, id: descriptor.id };
    else next.push(descriptor);
    this.state = normalize(next);
    this.persist();
    this.emit();
  }

  remove(id: string): boolean {
    if (id === this.defaultId()) return false; // 默认数据源不可删
    this.state = normalize(this.state.filter((item) => item.id !== id));
    this.persist();
    this.emit();
    return true;
  }

  setDefault(id: string): void {
    this.state = this.state.map((item) => ({ ...item, isDefault: item.id === id }));
    this.persist();
    this.emit();
  }

  reset(): void {
    this.state = [seedDefault()];
    this.persist();
    this.emit();
  }

  /** 生成一个未被占用的 id */
  suggestId(base: string): string {
    const slug = base
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "ds";
    const existing = new Set(this.state.map((item) => item.id));
    if (!existing.has(slug)) return slug;
    let index = 2;
    while (existing.has(`${slug}-${index}`)) index += 1;
    return `${slug}-${index}`;
  }
}

export const dataSourceStore = new DataSourceStore();

export function useDataSources(): DataSourceDescriptor[] {
  return useSyncExternalStore(
    dataSourceStore.subscribe,
    dataSourceStore.getSnapshot,
    dataSourceStore.getSnapshot,
  );
}

export function useDefaultDataSource(): DataSourceDescriptor {
  const list = useDataSources();
  return list.find((item) => item.isDefault) ?? list[0]!;
}
