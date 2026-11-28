/**
 * 把 @refinedev/supabase 适配成本平台的 DataProvider。
 *
 * 三件事：
 *  1. **资源名翻译**：平台内部统一用 `schema.table`（避免跨 schema 同名冲突），
 *     而 supabase provider 需要「裸表名 + `meta.schema`」，这里做双向翻译，
 *     页面层就完全不用关心 schema 头。
 *  2. **主键定位**：单列主键通过 `meta.idColumnName` 传给 supabase provider；
 *     联合主键（supabase provider 只支持单列 eq / match({id})）由本层降级为
 *     带条件的 getList 实现，因此联合主键表依然可以查看详情。
 *  3. **只读强制**：所有写方法在这里就被拦截（第一道防线），
 *     第二道在 supabase 的 guarded fetch 上，第三道在 UI。
 */
import type {
  BaseRecord,
  CreateManyParams,
  CreateManyResponse,
  CreateParams,
  CreateResponse,
  CustomParams,
  CustomResponse,
  DataProvider,
  DeleteManyParams,
  DeleteManyResponse,
  DeleteOneParams,
  DeleteOneResponse,
  GetListParams,
  GetListResponse,
  GetManyParams,
  GetManyResponse,
  GetOneParams,
  GetOneResponse,
  MetaQuery,
  UpdateManyParams,
  UpdateManyResponse,
  UpdateParams,
  UpdateResponse,
} from "@refinedev/core";
import { dataProvider as supabaseDataProvider } from "@refinedev/supabase";

import { appConfig } from "../config.ts";
import { recordIdToFilters } from "../lowcode/recordId.ts";
import { ReadOnlyViolationError } from "../postgrest/http.ts";
import { supabase, restBaseUrl, type AnySupabaseClient } from "./client.ts";
import { resolveTable } from "../datasources/registry.ts";
import { withWriteGuard } from "../datasources/writeGate.ts";

/**
 * 表解析器由**内核注册表**持有（`src/datasources/registry.ts`）：
 * catalogStore 注入，adapter 读取 —— 这样依赖方向是 adapter → core，不再违反 R1。
 */
export { resolveTable, setTableResolver, type TableResolution } from "../datasources/registry.ts";

export function parseResourceName(
  resource: string,
  defaultSchema = appConfig.defaultSchema,
): { schema: string; table: string } {
  const colon = resource.indexOf(":");
  const body = colon > 0 ? resource.slice(colon + 1) : resource;
  const index = body.indexOf(".");
  if (index > 0) return { schema: body.slice(0, index), table: body.slice(index + 1) };
  return { schema: defaultSchema, table: body };
}

/** 给 supabase provider 的入参补上 schema / idColumnName */
function decorate<T extends { resource: string; meta?: MetaQuery }>(
  params: T,
): T & { meta: MetaQuery } {
  const resolved = resolveTable(params.resource) ?? {
    ...parseResourceName(params.resource),
    primaryKey: ["id"],
  };
  const single = resolved.primaryKey.length === 1;
  return {
    ...params,
    resource: resolved.table,
    meta: {
      ...(params.meta ?? {}),
      schema: resolved.schema,
      ...(single ? { idColumnName: resolved.primaryKey[0]! } : {}),
    },
  };
}

export interface CreateDataProviderOptions {
  client?: AnySupabaseClient;
  readOnly?: boolean;
}

export function createSupabaseDataProvider(
  options: CreateDataProviderOptions = {},
): DataProvider {
  const readOnly = options.readOnly ?? appConfig.readOnly;
  const base = supabaseDataProvider(options.client ?? supabase);

  const guard = (action: string): never => {
    throw new ReadOnlyViolationError(action);
  };

  const provider: DataProvider = {
    getApiUrl: () => restBaseUrl(),

    async getList<TData extends BaseRecord = BaseRecord>(
      params: GetListParams,
    ): Promise<GetListResponse<TData>> {
      return base.getList<TData>(decorate(params));
    },

    async getOne<TData extends BaseRecord = BaseRecord>(
      params: GetOneParams,
    ): Promise<GetOneResponse<TData>> {
      const resolved = resolveTable(params.resource);
      // 联合主键：supabase provider 无法用单列 eq 定位，降级为带条件的单行查询
      if (resolved && resolved.primaryKey.length > 1) {
        const response = await base.getList<TData>({
          ...decorate(params),
          filters: recordIdToFilters(params.id, resolved.primaryKey) as never,
          pagination: { currentPage: 1, pageSize: 1, mode: "server" },
        });
        return { data: response.data[0] as TData };
      }
      return base.getOne<TData>(decorate(params));
    },

    async getMany<TData extends BaseRecord = BaseRecord>(
      params: GetManyParams,
    ): Promise<GetManyResponse<TData>> {
      const resolved = resolveTable(params.resource);
      if (resolved && resolved.primaryKey.length > 1) {
        const rows: TData[] = [];
        for (const id of params.ids) {
          const one = await provider.getOne<TData>({
            resource: params.resource,
            id,
            meta: params.meta,
          });
          if (one.data) rows.push(one.data);
        }
        return { data: rows };
      }
      return base.getMany<TData>(decorate(params));
    },

    create: async <TData extends BaseRecord = BaseRecord, TVariables = {}>(
      params: CreateParams<TVariables>,
    ): Promise<CreateResponse<TData>> => base.create<TData, TVariables>(decorate(params)),

    createMany: async <TData extends BaseRecord = BaseRecord, TVariables = {}>(
      params: CreateManyParams<TVariables>,
    ): Promise<CreateManyResponse<TData>> => base.createMany!<TData, TVariables>(decorate(params)),

    update: async <TData extends BaseRecord = BaseRecord, TVariables = {}>(
      params: UpdateParams<TVariables>,
    ): Promise<UpdateResponse<TData>> => base.update<TData, TVariables>(decorate(params)),

    updateMany: async <TData extends BaseRecord = BaseRecord, TVariables = {}>(
      params: UpdateManyParams<TVariables>,
    ): Promise<UpdateManyResponse<TData>> => base.updateMany!<TData, TVariables>(decorate(params)),

    deleteOne: async <TData extends BaseRecord = BaseRecord, TVariables = {}>(
      params: DeleteOneParams<TVariables>,
    ): Promise<DeleteOneResponse<TData>> => base.deleteOne<TData, TVariables>(decorate(params)),

    deleteMany: async <TData extends BaseRecord = BaseRecord, TVariables = {}>(
      params: DeleteManyParams<TVariables>,
    ): Promise<DeleteManyResponse<TData>> => base.deleteMany!<TData, TVariables>(decorate(params)),

    custom: (async <TData extends BaseRecord = BaseRecord, TQuery = unknown, TPayload = unknown>(
      params: CustomParams<TQuery, TPayload>,
    ): Promise<CustomResponse<TData>> => {
      if (readOnly && params.method !== "get") {
        return guard(`custom ${params.method} ${params.url}`);
      }
      throw new Error(
        "custom 未在 @refinedev/supabase 中实现；如需调用 RPC，请直接用 supabase 客户端（本平台只读，非 GET 会被拦截）。",
      );
    }) as DataProvider["custom"],
  };

  // 第 1 层拦截收成 withWriteGuard 单源（六个写方法的条件 stub 不再逐个手抄）。
  // writable 仍是 `!readOnly` —— VITE_PG_ALLOW_WRITE 逃生口的执法点（铁律 3）语义原样。
  return withWriteGuard(provider, {
    writable: !readOnly,
    deny: (action) => new ReadOnlyViolationError(action),
  });
}
