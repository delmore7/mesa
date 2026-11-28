/**
 * 运行时元数据目录：把 PostgREST 的 OpenAPI 结果缓存成可查询的目录，
 * 供低码平台生成页面、解析主键、判断列类型。
 *
 * 极简 store（无第三方状态库），通过 useSyncExternalStore 订阅。
 */
import { useSyncExternalStore } from "react";

import { appConfig } from "../config.ts";
import { getApp } from "../apps/store.ts";
import { getConfigSource } from "../config/configSource.ts";
import { resourceStore } from "../lowcode/resourceStore.ts";
import {
  introspectDataSource,
  parseResourceId,
  qualifyResourceId,
  resourceIdOf,
  setTableResolver,
  type TableResolution,
} from "../datasources/registry.ts";
import { dataSourceStore } from "../datasources/store.ts";

import type { ColumnMeta, SchemaMeta, TableMeta } from "../postgrest/types.ts";

export interface CatalogState {
  status: "idle" | "loading" | "ready" | "partial" | "error";
  /** 已成功加载的 schema */
  schemas: SchemaMeta[];
  /** schema -> 加载失败原因 */
  errors: Record<string, string>;
  loadedAt?: number;
}

/** 额外 schema 也是配置：存本地数据库（铁律 1） */
function readExtraSchemas(): string[] {
  const parsed = getConfigSource().read<unknown>("schemas");
  return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
}

function writeExtraSchemas(schemas: string[]): void {
  getConfigSource().write("schemas", schemas);
}

class CatalogStore {
  private state: CatalogState = { status: "idle", schemas: [], errors: {} };
  private listeners = new Set<() => void>();
  private tableIndex = new Map<string, TableMeta>();
  /** 用户额外添加的 schema（持久化在 localStorage） */
  private extraSchemas: string[] = [];
  private inflight: Promise<void> | null = null;

  constructor() {
    // 本地数据库是异步的：构造期先空，bootstrapConfig() 会调用 hydrateExtras()
    this.extraSchemas = [];
  }

  /** 启动水合：配置源就绪后调用 */
  hydrateExtras(): void {
    this.extraSchemas = readExtraSchemas();
  }

  getSnapshot = (): CatalogState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private emit(next: Partial<CatalogState>): void {
    this.state = {
      status: next.status ?? this.state.status,
      schemas: next.schemas ?? this.state.schemas,
      errors: next.errors ?? this.state.errors,
      loadedAt: next.loadedAt ?? this.state.loadedAt,
    };
    for (const listener of this.listeners) listener();
  }

  /**
   * 全部需要 introspection 的 schema（跨数据源的并集）。
   * 注意：真正决定"哪个数据源读哪些 schema"的是每个数据源的 `schemas` 字段。
   */
  configuredSchemas(): string[] {
    const merged = [
      ...getApp().schemas,
      ...dataSourceStore.enabled().flatMap((descriptor) => descriptor.schemas),
      ...this.extraSchemas,
    ];
    return [...new Set(merged.filter(Boolean))];
  }

  extraSchemaList(): string[] {
    return [...this.extraSchemas];
  }

  addSchema(schema: string): void {
    const name = schema.trim();
    if (!name || this.configuredSchemas().includes(name)) return;
    this.extraSchemas.push(name);
    writeExtraSchemas(this.extraSchemas);
  }

  removeSchema(schema: string): void {
    if (!this.extraSchemas.includes(schema)) return;
    this.extraSchemas = this.extraSchemas.filter((item) => item !== schema);
    writeExtraSchemas(this.extraSchemas);
    this.emit({ schemas: this.state.schemas.filter((item) => item.name !== schema) });
    this.rebuildIndex();
  }

  getSchemaNames(): string[] {
    return this.configuredSchemas();
  }

  getTable(resource: string): TableMeta | undefined {
    const direct = this.tableIndex.get(resource);
    if (direct) return direct;
    return this.tableIndex.get(this.normalize(resource));
  }

  /** 供 supabase DataProvider 适配层解析 `schema.table` */
  resolve(resource: string): TableResolution | undefined {
    const table = this.getTable(resource);
    if (!table) return undefined;
    return {
      schema: table.schema,
      table: table.name,
      primaryKey: table.primaryKey,
      dataSourceId: table.dataSource ?? dataSourceStore.defaultId(),
    };
  }

  getColumn(resource: string, field: string): ColumnMeta | undefined {
    return this.getTable(resource)?.columns.find((column) => column.name === field);
  }

  /** 允许 `ds:schema.table` / `schema.table` / 裸 `table`（裸名唯一时也能解析） */
  normalize(resource: string): string {
    const parsed = parseResourceId(resource);
    if (resource.includes(":") || resource.includes(".")) {
      return qualifyResourceId(parsed.dataSourceId, parsed.schema, parsed.table);
    }
    const matches = this.state.schemas
      .map((schema) => `${schema.name}.${resource}`)
      .filter((id) => this.tableIndex.has(id));
    if (matches.length === 1) return matches[0]!;
    return `${appConfig.defaultSchema}.${resource}`;
  }

  allTables(): TableMeta[] {
    return this.state.schemas.flatMap((schema) => schema.tables);
  }

  private rebuildIndex(): void {
    this.tableIndex = new Map();
    for (const schema of this.state.schemas) {
      for (const table of schema.tables) {
        // 尊重显式 resourceId（REST 手工资源），否则按「数据源 + schema.table」限定
        this.tableIndex.set(resourceIdOf({ ...table, schema: table.schema ?? schema.name }), table);
      }
    }
    setTableResolver((resource) => this.resolve(resource));
  }

  /** 加载配置中的 schema（并发）。重复调用会复用进行中的请求。 */
  async load(force = false): Promise<void> {
    if (this.inflight && !force) return this.inflight;
    this.emit({ status: "loading" });

    const promise = (async () => {
      const sources = dataSourceStore.enabled();
      const schemas: SchemaMeta[] = [];
      const errors: Record<string, string> = {};

      // 逐数据源加载（彼此独立：一个挂了不影响其它）
      const results = await Promise.all(
        sources.map(async (descriptor) => {
          try {
            const loaded = await introspectDataSource(descriptor);
            return { descriptor, loaded, error: undefined as string | undefined };
          } catch (error) {
            return {
              descriptor,
              loaded: [] as SchemaMeta[],
              error: error instanceof Error ? error.message : String(error),
            };
          }
        }),
      );

      for (const { descriptor, loaded, error } of results) {
        if (error) {
          errors[`${descriptor.label}（${descriptor.id}）`] = error;
          continue;
        }
        for (const schema of loaded) {
          schemas.push({
            ...schema,
            tables: schema.tables.map((table) => ({ ...table, dataSource: descriptor.id })),
          });
        }
      }

      this.state = {
        status:
          schemas.length === 0 ? "error" : Object.keys(errors).length > 0 ? "partial" : "ready",
        schemas,
        errors,
        loadedAt: Date.now(),
      };
      this.rebuildIndex();
      this.applyPersistedSamples();
      for (const listener of this.listeners) listener();
    })().finally(() => {
      this.inflight = null;
    });

    this.inflight = promise;
    return promise;
  }

  /** 用已有的 SchemaMeta 覆盖（测试/离线用） */
  hydrate(schemas: SchemaMeta[]): void {
    this.state = { status: "ready", schemas, errors: {}, loadedAt: Date.now() };
    this.rebuildIndex();
    for (const listener of this.listeners) listener();
  }

  /**
   * 把采样得到的候选值合并进内存目录，低码表单/筛选栏会自动变成下拉框。
   * 数据来自用户显式触发的"采样"，只读且限量。
   */
  applySamples(resource: string, samples: Record<string, string[]>): void {
    const target = this.getTable(resource);
    if (!target) return;
    const schemas = this.state.schemas.map((schema) => {
      if (schema.name !== target.schema) return schema;
      return {
        ...schema,
        tables: schema.tables.map((table) => {
          if (table.name !== target.name) return table;
          return {
            ...table,
            columns: table.columns.map((column) =>
              samples[column.name]?.length
                ? { ...column, samples: samples[column.name] }
                : column,
            ),
          };
        }),
      };
    });
    this.state = { ...this.state, schemas };
    this.rebuildIndex();
    for (const listener of this.listeners) listener();
  }

  /** 重新应用历史上采样过的候选值（用于刷新页面后仍保留下拉框） */
  applyPersistedSamples(): void {
    for (const config of resourceStore.list()) {
      if (!config.valueSamples) continue;
      this.applySamples(config.id, config.valueSamples);
    }
  }
}

export const catalogStore = new CatalogStore();

export function useCatalog(): CatalogState {
  return useSyncExternalStore(catalogStore.subscribe, catalogStore.getSnapshot, catalogStore.getSnapshot);
}

/** 把 `schema.table` 拆开（低码配置里统一用这个 id） */
export function splitResource(resource: string): { schema: string; table: string } {
  const parsed = parseResourceId(resource);
  return { schema: parsed.schema, table: parsed.table };
}

/** 猜测一个表"最适合当标签"的文本列，用于外键下拉展示 */
export function guessLabelColumn(table: TableMeta): ColumnMeta | undefined {
  const preferred = ["name", "title", "label", "display_name", "company_name", "plant_name", "username"];
  for (const key of preferred) {
    const column = table.columns.find((item) => item.name === key);
    if (column) return column;
  }
  return table.columns.find((column) => column.kind === "string") ??
    table.columns.find((column) => column.kind === "text");
}
