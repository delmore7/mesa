/**
 * 低码资源配置：用户在平台上"一键生成"的管理页面配置。
 *
 * 全部持久化在浏览器 localStorage，不写远端数据库。
 */
import { useSyncExternalStore } from "react";

import { getConfigSource } from "../config/configSource.ts";

import type { SchemaMeta, TableMeta } from "../postgrest/types.ts";

export interface ResourceConfig {
  /** `${schema}.${table}` */
  id: string;
  schema: string;
  table: string;
  label: string;
  /** antd 图标名（AppLayout 里映射） */
  icon?: string;
  group?: string;
  enabled: boolean;
  order: number;
  /** 该资源是否只读（默认跟随全局） */
  readOnly: boolean;
  pageSize: number;
  /** 列表展示列；空数组 = 自动 */
  listColumns: string[];
  /** 列表页筛选字段；空数组 = 自动 */
  filterColumns: string[];
  /** 表单字段；空数组 = 自动 */
  formColumns: string[];
  hiddenColumns: string[];
  /** 字段显示名覆盖：列名 -> 显示名（列表表头/详情 label/表单 label/筛选 label 通用） */
  columnLabels?: Record<string, string>;
  /** 自定义路由别名（形如 /org-management）；空 = 使用默认 /{schema}.{table} */
  route?: string;
  defaultSortField?: string;
  defaultSortOrder?: "asc" | "desc";
  /** 采样得到的候选值（列名 -> 候选值），用于下拉框 */
  valueSamples?: Record<string, string[]>;
  createdAt: number;
  updatedAt: number;
}

/** 配置从本地数据库读写（铁律 1）；键由 configSource 按 appId 命名空间化 */

// ---------------------------------------------------------------- 显示名

/**
 * 字段显示名：优先取低码配置里的 columnLabels，否则回退到传入的默认值（通常是列名）。
 * 列表表头 / 详情 label / 表单 label / 筛选 label 统一走这里，保证一处配置全局生效。
 */
export function fieldLabel(
  config: ResourceConfig | undefined,
  name: string,
  fallback?: string,
): string {
  const custom = config?.columnLabels?.[name];
  return custom && custom.trim() ? custom.trim() : fallback ?? name;
}

/** 归一化路由别名：去首尾斜杠（`/org/` -> `org`） */
export function normalizeRoute(route: string): string {
  return route.trim().replace(/^\/+/, "").replace(/\/+$/, "");
}

// ---------------------------------------------------------------- 自动推导

const LIST_PREFERRED = ["company_name", "plant_name", "name", "title", "username", "watername"];
const FILTER_PREFERRED = ["plant_name", "company_name", "name", "title", "status", "data_status", "node_type", "water_type"];

export function createDefaultConfig(table: TableMeta, index: number): ResourceConfig {
  const now = Date.now();
  return {
    id: `${table.schema}.${table.name}`,
    schema: table.schema,
    table: table.name,
    label: table.description?.slice(0, 40) || table.name,
    group: table.schema === "public" ? "系统管理" : table.schema,
    enabled: true,
    order: index,
    readOnly: true,
    pageSize: 20,
    listColumns: [],
    filterColumns: [],
    formColumns: [],
    hiddenColumns: [],
    createdAt: now,
    updatedAt: now,
  };
}

/** 列表页默认展示列：主键 + 优先列 + 若干普通列，最多 10 列 */
export function autoListColumns(table: TableMeta): string[] {
  const columns = table.columns;
  const picked: string[] = [];
  const push = (name: string | undefined) => {
    if (name && !picked.includes(name) && picked.length < 10) picked.push(name);
  };

  for (const key of columnNamesByPreference(columns, LIST_PREFERRED)) push(key);
  for (const column of columns) {
    if (column.kind === "json") continue;
    if (column.maxLength !== undefined && column.maxLength > 500) continue;
    push(column.name);
  }
  return picked;
}

function columnNamesByPreference(
  columns: TableMeta["columns"],
  preferred: string[],
): string[] {
  const result: string[] = [];
  for (const column of columns) {
    if (column.primaryKey) result.push(column.name);
  }
  for (const key of preferred) {
    if (columns.some((column) => column.name === key)) result.push(key);
  }
  return result;
}

/** 列表页默认筛选字段：优先 enum / 状态类 / 名称类，最多 5 个 */
export function autoFilterColumns(table: TableMeta): string[] {
  const picked: string[] = [];
  const push = (name: string) => {
    if (!picked.includes(name) && picked.length < 5) picked.push(name);
  };

  for (const key of FILTER_PREFERRED) {
    const column = table.columns.find((item) => item.name === key);
    if (column) push(column.name);
  }
  for (const column of table.columns) {
    if ((column.enumValues?.length ?? 0) > 0) push(column.name);
  }
  for (const column of table.columns) {
    if (column.kind === "boolean") push(column.name);
  }
  for (const column of table.columns) {
    if (column.kind === "datetime" || column.kind === "date") push(column.name);
  }
  for (const column of table.columns) {
    if (column.kind === "string") push(column.name);
  }
  return picked;
}

/** 表单字段：排除服务端自动生成的列，最多 40 个 */
export function autoFormColumns(table: TableMeta): string[] {
  return table.columns
    .filter((column) => {
      const generated =
        column.hasDefault &&
        (column.kind === "datetime" || column.kind === "integer" || column.kind === "uuid");
      return !generated;
    })
    .map((column) => column.name)
    .slice(0, 40);
}

// ---------------------------------------------------------------- store

interface ResourceState {
  configs: ResourceConfig[];
}

class ResourceStore {
  private state: ResourceState = { configs: [] };
  private listeners = new Set<() => void>();

  constructor() {
    // 本地数据库是异步的：构造期先给空状态，bootstrapConfig() 会立刻水合
    this.state = { configs: [] };
  }

  private read(): ResourceConfig[] {
    const parsed = getConfigSource().read<unknown>("resources");
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is ResourceConfig => {
        return (
          typeof item === "object" &&
          item !== null &&
          typeof (item as ResourceConfig).id === "string" &&
          typeof (item as ResourceConfig).table === "string"
        );
      })
      .sort((a, b) => a.order - b.order);
  }

  /** 启动水合：配置源就绪后调用（在 React 渲染之前） */
  hydrate(): void {
    this.state = { configs: this.read() };
    this.emit();
  }

  private persist(): void {
    getConfigSource().write("resources", this.state.configs);
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  getSnapshot = (): ResourceState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  list(): ResourceConfig[] {
    return this.state.configs;
  }

  enabled(): ResourceConfig[] {
    return this.state.configs.filter((config) => config.enabled);
  }

  get(id: string): ResourceConfig | undefined {
    return this.state.configs.find((config) => config.id === id);
  }

  /** 按自定义路由别名查找（忽略首尾斜杠） */
  findByRoute(route: string): ResourceConfig | undefined {
    const target = normalizeRoute(route);
    if (!target) return undefined;
    return this.state.configs.find(
      (config) => config.route && normalizeRoute(config.route) === target,
    );
  }

  upsert(config: ResourceConfig): void {
    const next = [...this.state.configs];
    const index = next.findIndex((item) => item.id === config.id);
    const merged: ResourceConfig = { ...config, updatedAt: Date.now() };
    if (index >= 0) next[index] = merged;
    else next.push({ ...merged, createdAt: Date.now(), order: next.length });
    next.sort((a, b) => a.order - b.order);
    this.state = { configs: next };
    this.persist();
    this.emit();
  }

  patch(id: string, changes: Partial<ResourceConfig>): void {
    const existing = this.get(id);
    if (!existing) return;
    this.upsert({ ...existing, ...changes, id: existing.id });
  }

  remove(id: string): void {
    this.state = { configs: this.state.configs.filter((item) => item.id !== id) };
    this.persist();
    this.emit();
  }

  removeMany(ids: string[]): void {
    const set = new Set(ids);
    this.state = { configs: this.state.configs.filter((item) => !set.has(item.id)) };
    this.persist();
    this.emit();
  }

  /**
   * 首次接入某个应用时，按它的场景范围播种默认配置（"接上数据就长出应用"）。
   * 仅当该应用当前**没有任何配置**时才执行 —— 避免把用户主动删掉的页面又长回来。
   */
  ensureScopeDefaults(
    tables: Array<{ schema: string; name: string }>,
    inScope: (resourceId: string) => boolean,
    toConfig: (table: never, index: number) => ResourceConfig,
  ): number {
    if (this.state.configs.length > 0) return 0;
    const scoped = tables.filter((table) => inScope(`${table.schema}.${table.name}`));
    if (scoped.length === 0) return 0;
    const configs = scoped.map((table, index) => toConfig(table as never, index));
    this.state = { configs };
    this.persist();
    this.emit();
    return configs.length;
  }

  /** 一键为整张 schema 生成配置 */
  generateForSchema(schema: SchemaMeta): number {
    let created = 0;
    const next = [...this.state.configs];
    schema.tables.forEach((table, index) => {
      const id = `${schema.name}.${table.name}`;
      if (next.some((item) => item.id === id)) return;
      next.push(createDefaultConfig(table, next.length + index));
      created += 1;
    });
    next.forEach((item, index) => {
      item.order = index;
    });
    this.state = { configs: next };
    this.persist();
    this.emit();
    return created;
  }

  exportJson(): string {
    return JSON.stringify(
      {
        version: 1,
        exportedAt: new Date().toISOString(),
        resources: this.state.configs,
      },
      null,
      2,
    );
  }

  importJson(json: string): { imported: number; error?: string } {
    try {
      const parsed = JSON.parse(json) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : ((parsed as { resources?: unknown }).resources as unknown);
      if (!Array.isArray(list)) return { imported: 0, error: "JSON 里没有 resources 数组" };
      const incoming = list as ResourceConfig[];
      const merged = [...this.state.configs];
      let imported = 0;
      for (const config of incoming) {
        if (!config?.id || !config.table) continue;
        const index = merged.findIndex((item) => item.id === config.id);
        if (index >= 0) merged[index] = { ...merged[index]!, ...config };
        else merged.push(config);
        imported += 1;
      }
      this.state = { configs: merged.sort((a, b) => a.order - b.order) };
      this.persist();
      this.emit();
      return { imported };
    } catch (error) {
      return { imported: 0, error: error instanceof Error ? error.message : String(error) };
    }
  }
}

export const resourceStore = new ResourceStore();

export function useResources(): ResourceConfig[] {
  return useSyncExternalStore(resourceStore.subscribe, resourceStore.getSnapshot, resourceStore.getSnapshot)
    .configs;
}

export function useResourceConfig(id: string | undefined): ResourceConfig | undefined {
  const configs = useResources();
  if (!id) return undefined;
  return configs.find((config) => config.id === id);
}
