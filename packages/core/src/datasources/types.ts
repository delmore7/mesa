/**
 * 过渡 re-export：数据源纯配置类型已迁至 `packages/contracts/src/datasource/`（P1，2026-11-28）。
 *
 * `RegistryFactories` 留在 core：它是 adapter 层装配口，依赖 `@refinedev/core` 的
 * `DataProvider` 与 `postgrest/types.ts` 的 `SchemaMeta`，不属于可跨端共享的纯契约。
 */
import type { DataProvider } from "@refinedev/core";
import type { SchemaMeta } from "../postgrest/types.ts";
import type { DataSourceDescriptor } from "../../../contracts/src/datasource/types.ts";

export * from "../../../contracts/src/datasource/types.ts";

export interface RegistryFactories {
  /** 由 adapter 层提供：为某个数据源构造 refine DataProvider */
  buildProvider: (descriptor: DataSourceDescriptor) => DataProvider;
  /** 由 adapter 层提供：读取该数据源的表结构 */
  introspect: (descriptor: DataSourceDescriptor) => Promise<SchemaMeta[]>;
}
