/**
 * 数据源工厂的 **adapter 实现**（由 shell 注入内核；内核不 import 本文件，遵守边界规则 R1）。
 *
 * 两种 postgrest 数据源的取数路径：
 *  - `useAppProxy !== false`（默认，推荐）：走应用内置的 `/rest/v1` 反代 → **同源**，零 CORS 风险；
 *    多个 postgrest 数据源可以共用这一条反代（用各自的 schema 列表区分数据面）。
 *  - `useAppProxy === false` + 绝对 baseUrl：postgrest-js 直连该地址（浏览器直连需要目标服务在
 *    CORS 白名单里放行 `Range` / `Range-Unit`，否则数据请求会被预检拦下 —— 连接测试会提示）。
 */
import { dataProvider as supabaseDataProvider } from "@refinedev/supabase";
import type { DataProvider } from "@refinedev/core";

import { appConfig, getExtraHeaders } from "../config.ts";
import { resolveAuth } from "../datasources/auth.ts";
import { createSupabaseClient } from "./client.ts";
import { introspectSchema } from "../postgrest/introspect.ts";
import { PostgrestClient, ReadOnlyViolationError } from "../postgrest/http.ts";
import type { SchemaMeta } from "../postgrest/types.ts";
import type { ProviderFactory } from "../datasources/registry.ts";
import type { DataSourceDescriptor } from "../datasources/types.ts";
import { createSupabaseDataProvider } from "./dataProvider.ts";

function resolveBaseUrl(descriptor: DataSourceDescriptor): { baseUrl: string; rewriteTo: string } {
  if (descriptor.useAppProxy !== false) {
    // 同源 origin + 反代（默认数据源由 vite/nginx 把 /rest/v1 反代到真实 PostgREST）
    return { baseUrl: appConfig.supabaseUrl, rewriteTo: appConfig.pgUrl };
  }
  return { baseUrl: appConfig.supabaseUrl, rewriteTo: descriptor.baseUrl };
}

function authHeaders(descriptor: DataSourceDescriptor): Record<string, string> {
  // 数据源级只读 JWT：只存引用（环境变量名），运行时解析（window.__MODU_ENV__ → import.meta.env）
  const resolved = resolveAuth(descriptor).headers;
  if (Object.keys(resolved).length > 0) return resolved;
  // 兼容旧配置：默认数据源可用构建期 VITE_PG_TOKEN
  if (descriptor.isDefault && appConfig.token) return { Authorization: `Bearer ${appConfig.token}` };
  return {};
}

function buildPostgrestProvider(descriptor: DataSourceDescriptor): DataProvider {
  const { baseUrl, rewriteTo } = resolveBaseUrl(descriptor);
  const client = createSupabaseClient({ baseUrl, rewriteTo, headers: authHeaders(descriptor) });
  return createSupabaseDataProvider({ client, readOnly: true });
}

/** 直连式 introspect：只发 GET（CORS 白名单里有 accept-profile，跨域可用） */
async function introspectPostgrest(descriptor: DataSourceDescriptor): Promise<SchemaMeta[]> {
  const client = new PostgrestClient({
    apiUrl: descriptor.baseUrl,
    defaultSchema: descriptor.schemas[0] ?? appConfig.defaultSchema,
    getHeaders: () => ({ ...getExtraHeaders(), ...authHeaders(descriptor) }),
    guard: ({ method, url }) => {
      if (method !== "GET" && method !== "HEAD") throw new ReadOnlyViolationError(`${method} ${url}`);
    },
  });
  const schemas = descriptor.schemas.length > 0 ? descriptor.schemas : [appConfig.defaultSchema];
  const results = await Promise.all(schemas.map((name) => introspectSchema(client, name)));
  return results;
}

/** PostgREST 数据源的 ProviderFactory（@refinedev/supabase provider + OpenAPI introspection） */
export const postgrestFactory: ProviderFactory = {
  buildProvider: (descriptor) => buildPostgrestProvider(descriptor),
  introspect: (descriptor) => introspectPostgrest(descriptor),
  headers: (descriptor) => authHeaders(descriptor),
  /** 连接测试沿用 introspection（只发 GET）；凭据解析情况一并回报 */
  test: async (descriptor) => {
    const schemas = await introspectPostgrest(descriptor);
    const auth = resolveAuth(descriptor);
    const count = schemas.reduce((sum, schema) => sum + schema.tables.length, 0);
    return {
      count,
      detail: [
        schemas.map((schema) => `${schema.name}:${schema.tables.length}`).join(" · "),
        auth.note,
      ]
        .filter(Boolean)
        .join(" · "),
    };
  },
};

export { supabaseDataProvider };
