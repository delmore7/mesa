/**
 * 数据源注册表（内核）。
 *
 * 边界纪律：内核不得依赖 adapter（规则 R1）。因此本文件**不 import 任何数据源 SDK**；
 * postgrest 的 provider/introspection 由 adapter 层在启动时注入（见 src/supabase/datasourceFactories.ts），
 * mock 数据源则完全在核心里（无网络依赖）。
 */
import type { DataProvider, DataProviders } from "@refinedev/core";

import type { SchemaMeta } from "../postgrest/types.ts";
import { createMockDataProvider } from "./mock/provider.ts";
import { MOCK_DATA_SOURCE_ID, MOCK_TABLES, mockSchemas } from "./mock/tables.ts";
import { dataSourceStore, DEFAULT_DATA_SOURCE_ID } from "./store.ts";
import {
  hasDataSourcePrefix,
  type DataSourceDescriptor,
  type DataSourceKind,
  type ParsedResourceId,
} from "./types.ts";

/**
 * 一种 kind 的集成实现（由 adapter / feature 层注册）。
 * 这是"配置界面能添加这些数据源"的真正扩展点：
 * 加一种数据源 = 实现这三个函数 + 在 shell 里注册一行（界面按 kind 元数据自动出表单）。
 */
export interface ProviderFactory {
  buildProvider: (descriptor: DataSourceDescriptor) => DataProvider;
  /** 可选：能否自动读结构（不支持时用 descriptor.resources 手工声明） */
  introspect?: (descriptor: DataSourceDescriptor) => Promise<SchemaMeta[]>;
  /** 可选：连接测试（默认用 introspect；不支持 introspect 的用这个） */
  test?: (descriptor: DataSourceDescriptor) => Promise<{ count: number; detail: string }>;
  /** 可选：运行时解析请求头（凭据引用 → 实际值） */
  headers?: (descriptor: DataSourceDescriptor) => Record<string, string>;
}

const factoriesByKind = new Map<DataSourceKind, ProviderFactory>();

export function registerProviderFactory(kind: DataSourceKind, factory: ProviderFactory): void {
  factoriesByKind.set(kind, factory);
}

export function registeredKinds(): DataSourceKind[] {
  return [...factoriesByKind.keys()];
}

/** 表解析结果：provider 需要它来定位主键（单列 → meta.idColumnName；联合 → 条件查询） */
export interface TableResolution {
  schema: string;
  table: string;
  primaryKey: string[];
  dataSourceId: string;
}

let resolveTableFn: (resource: string) => TableResolution | undefined = () => undefined;

/** 由 catalogStore 注入（内核内部依赖，方向为 catalog → registry） */
export function setTableResolver(resolver: (resource: string) => TableResolution | undefined): void {
  resolveTableFn = resolver;
}

/** adapter 侧读取（adapter → core 是允许的方向） */
export function resolveTable(resource: string): TableResolution | undefined {
  return resolveTableFn(resource);
}

function factoryOf(kind: DataSourceKind): ProviderFactory | undefined {
  return factoriesByKind.get(kind);
}

export function parseResourceId(resourceId: string): ParsedResourceId {
  const split = (body: string): { schema: string; table: string } => {
    const index = body.indexOf(".");
    if (index <= 0) return { schema: "", table: body };
    return { schema: body.slice(0, index), table: body.slice(index + 1) };
  };
  if (!hasDataSourcePrefix(resourceId)) {
    return { dataSourceId: dataSourceStore.defaultId(), ...split(resourceId) };
  }
  const colon = resourceId.indexOf(":");
  const dataSourceId = resourceId.slice(0, colon);
  return { dataSourceId, ...split(resourceId.slice(colon + 1)) };
}

/** 生成资源 id：默认数据源不加前缀（向后兼容）；没有 schema 的（REST）只有表名 */
export function qualifyResourceId(dataSourceId: string, schema: string, table: string): string {
  const bare = schema ? `${schema}.${table}` : table;
  return dataSourceId === dataSourceStore.defaultId() ? bare : `${dataSourceId}:${bare}`;
}

/** 表对象 → 资源 id（尊重显式 resourceId 覆盖） */
export function resourceIdOf(table: {
  dataSource?: string;
  schema: string;
  name: string;
  resourceId?: string;
}): string {
  if (table.resourceId) return table.resourceId;
  return qualifyResourceId(table.dataSource ?? dataSourceStore.defaultId(), table.schema, table.name);
}

export function resourceDataSourceId(resourceId: string): string {
  return parseResourceId(resourceId).dataSourceId;
}

/** 为一个数据源构造 refine DataProvider */
export function buildProvider(dataSourceId?: string): DataProvider {
  const descriptor = dataSourceStore.get(dataSourceId);
  if (!descriptor) throw new Error(`未知数据源：${dataSourceId}`);
  if (descriptor.kind === "mock") return createMockDataProvider(descriptor.id);
  const factory = factoryOf(descriptor.kind);
  if (!factory) throw new Error(`数据源类型 ${descriptor.kind} 尚未注册实现（registerProviderFactory）`);
  return factory.buildProvider(descriptor);
}

/** refine 的多 provider 映射：每个数据源一个 key，默认数据源同时占用 "default" */
export function toRefineProviders(): DataProviders {
  const providers: DataProviders = {} as DataProviders;
  const defaultId = dataSourceStore.defaultId();
  for (const descriptor of dataSourceStore.enabled()) {
    let provider: DataProvider;
    try {
      provider = buildProvider(descriptor.id);
    } catch (error) {
      console.warn(`[modu] 数据源 ${descriptor.id} 的 provider 构造失败：`, error);
      continue;
    }
    providers[descriptor.id] = provider;
    if (descriptor.id === defaultId) providers.default = provider;
  }
  if (!providers.default) {
    // 兜底：保证 refine 一定有 default
    providers.default = buildProvider(defaultId);
  }
  return providers;
}

/**
 * REST 这类没有 OpenAPI 的数据源：用**手工声明的资源名**合成结构，
 * 列信息为空（查询时按返回数据动态推断），因此它们也能出现在侧边栏/结构浏览器/spec 里。
 */
function manualResourceSchemas(descriptor: DataSourceDescriptor): SchemaMeta[] {
  const tables = (descriptor.resources ?? [])
    .map((name) => name.trim())
    .filter(Boolean)
    .map<SchemaMeta["tables"][number]>((name) => ({
      schema: descriptor.id,
      name,
      kind: "view",
      writable: false,
      primaryKey: ["id"],
      description: `${descriptor.label} · 手工声明的 REST 资源`,
      dataSource: descriptor.id,
      resourceId: `${descriptor.id}:${name}`,
      columns: [],
    }));
  return tables.length > 0
    ? [{ name: descriptor.id, tables, loadedAt: Date.now() }]
    : [];
}

/** 连接测试：优先 test()，否则 introspect()，再否则按"不支持"返回 */
export async function testDataSource(
  descriptor: DataSourceDescriptor,
): Promise<{ count: number; detail: string }> {
  if (descriptor.kind === "mock") {
    const schemas = mockSchemas(descriptor.id);
    return {
      count: schemas.reduce((sum, schema) => sum + schema.tables.length, 0),
      detail: schemas.map((schema) => `${schema.name}:${schema.tables.length}`).join(" · "),
    };
  }
  const factory = factoryOf(descriptor.kind);
  if (factory?.test) return factory.test(descriptor);
  const schemas = await introspectDataSource(descriptor);
  return {
    count: schemas.reduce((sum, schema) => sum + schema.tables.length, 0),
    detail: schemas.map((schema) => `${schema.name}:${schema.tables.length}`).join(" · ") || "无可读结构",
  };
}

/** 运行时请求头（凭据引用 → 实际值） */
export function headersFor(descriptor: DataSourceDescriptor): Record<string, string> {
  const factory = factoryOf(descriptor.kind);
  return factory?.headers?.(descriptor) ?? {};
}

/** 读取一个数据源的结构 */
export async function introspectDataSource(descriptor: DataSourceDescriptor): Promise<SchemaMeta[]> {
  if (descriptor.kind === "mock") return mockSchemas(descriptor.id);
  if (descriptor.kind === "rest") return manualResourceSchemas(descriptor);
  const factory = factoryOf(descriptor.kind);
  if (!factory) throw new Error(`数据源类型 ${descriptor.kind} 尚未注册实现`);
  if (!factory.introspect) return manualResourceSchemas(descriptor);
  const schemas = await factory.introspect(descriptor);
  // 打上数据源标记，便于资源 id 生成与展示
  return schemas.map((schema) => ({
    ...schema,
    tables: schema.tables.map((table) => ({ ...table, dataSource: descriptor.id })),
  }));
}

export { DEFAULT_DATA_SOURCE_ID };

/** 内置示例 mock 数据源（demo）：bootstrap 自动补齐，数据源页的「加示例 mock」用同一份 */
export function builtinMockDescriptor(): DataSourceDescriptor {
  return {
    id: MOCK_DATA_SOURCE_ID,
    kind: "mock",
    label: "示例 Mock（离线样例数据）",
    baseUrl: "",
    schemas: [],
    readOnly: true,
    enabled: true,
    useAppProxy: false,
    description: `${MOCK_TABLES.length} 张样例表：${MOCK_TABLES.map((table) => `${table.schema}.${table.name}`).join("、")}`,
  };
}
