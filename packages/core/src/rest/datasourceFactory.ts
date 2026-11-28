/**
 * REST 数据源的 ProviderFactory。
 *
 * 想直接换成 refine 官方包，把 buildProvider 换成：
 *   import { dataProvider as simpleRestDataProvider } from "@refinedev/simple-rest";
 *   buildProvider: (d) => simpleRestDataProvider(d.baseUrl)
 * 线上约定与内置实现一致（见 src/rest/dataProvider.ts 顶部注释）。
 */
import { resolveAuth, resolveAuthHeaders } from "../datasources/auth.ts";
import type { ProviderFactory } from "../datasources/registry.ts";
import type { DataSourceDescriptor } from "../datasources/types.ts";
import { createRestDataProvider } from "./dataProvider.ts";

function headers(descriptor: DataSourceDescriptor): Record<string, string> {
  return resolveAuth(descriptor).headers;
}

/** 每请求解析（tokenEndpoint 流程会在这里申请/刷新，带缓存） */
function dynamicHeaders(descriptor: DataSourceDescriptor): () => Promise<Record<string, string>> {
  return () => resolveAuthHeaders(descriptor);
}

export const restFactory: ProviderFactory = {
  headers,
  buildProvider: (descriptor) =>
    createRestDataProvider({
      baseUrl: descriptor.baseUrl,
      dataSourceId: descriptor.id,
      headers: headers(descriptor),
      label: descriptor.label,
      responseShape: descriptor.responseShape,
      paginationStyle: descriptor.paginationStyle,
      pathPrefix: descriptor.pathPrefix,
      getHeaders: dynamicHeaders(descriptor),
    }),

  // 没有 OpenAPI：不做 introspection（资源由 descriptor.resources 手工声明）

  /** 连接测试：对探测资源发一次 pageSize=1 的列表请求，看能否返回数据 */
  async test(descriptor) {
    const resource = (descriptor.probeResource || descriptor.resources?.[0] || "").trim();
    if (!resource) {
      return { count: 0, detail: "未声明资源，无法测试（请在配置里填「资源列表」或「连接测试用资源」）" };
    }
    const provider = createRestDataProvider({
      baseUrl: descriptor.baseUrl,
      dataSourceId: descriptor.id,
      headers: headers(descriptor),
      label: descriptor.label,
      responseShape: descriptor.responseShape,
      paginationStyle: descriptor.paginationStyle,
      pathPrefix: descriptor.pathPrefix,
      getHeaders: dynamicHeaders(descriptor),
    });
    const auth = resolveAuth(descriptor);
    const result = await provider.getList({
      resource,
      pagination: { currentPage: 1, pageSize: 1, mode: "server" },
      filters: [],
      sorters: [],
      meta: {},
    });
    const detail = `GET ${descriptor.baseUrl.replace(/\/+$/, "")}/${resource} · 返回 total=${
      (result as { total?: number }).total ?? "?"
    }${auth.note ? ` · ${auth.note}` : ""}`;
    return { count: Array.isArray(result.data) ? result.data.length : 0, detail };
  },
};
