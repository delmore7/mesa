/**
 * 自研的 PostgREST 只读客户端：只用于
 *  - OpenAPI introspection（拉表结构）
 *  - 少量直接诊断/预览（如候选值采样）
 *
 * 数据 CRUD 走 `@refinedev/supabase`（见 src/supabase/）。
 * 这里的 guard 无条件拦截非 GET：introspection 本身永远是只读的。
 */
import { appConfig, getExtraHeaders } from "../config.ts";
import { PostgrestClient, ReadOnlyViolationError } from "./http.ts";

export const openapiClient = new PostgrestClient({
  apiUrl: appConfig.pgUrl,
  defaultSchema: appConfig.defaultSchema,
  getHeaders: getExtraHeaders,
  guard: ({ method, url }) => {
    if (method !== "GET" && method !== "HEAD") {
      throw new ReadOnlyViolationError(`${method} ${url}`);
    }
  },
});
