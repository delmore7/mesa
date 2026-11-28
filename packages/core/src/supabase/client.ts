/**
 * supabase-js 客户端（底层 postgrest-js）。
 *
 * 针对「纯 PostgREST、非 Supabase 托管」的三处适配（均已实测）：
 *  1. 路径：supabase-js 固定请求 `<baseUrl>/rest/v1/...`，因此把 baseUrl 设为同源，
 *     由 vite/nginx 把 `/rest/v1` 反代到 PostgREST 的 `/pgrest`（见 vite.config.ts）。
 *  2. 鉴权：supabase-js 会强制注入 `Authorization: Bearer <key>`。本 PostgREST 配了
 *     JWT secret，非法 token 会 401（PGRST301）。这里在 fetch 层抹掉该头，
 *     让请求以匿名身份通过（实测空 Authorization 被服务端忽略）。
 *  3. 噪声头：`apikey` / `x-client-info` 是 Supabase 网关的东西，PostgREST 不认，
 *     而且不在服务端 CORS 白名单里，一并去掉。
 *
 * 同时这层 fetch 承担「第二道只读防线」与请求日志。
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import { appConfig, getExtraHeaders } from "../config.ts";
import { ReadOnlyViolationError } from "../postgrest/http.ts";
import { requestLog } from "../postgrest/requestLog.ts";
import { runRequestMiddlewares } from "../programmability/registry.ts";

const NOISE_HEADERS = ["apikey", "x-client-info"];

function resolveUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function resolveMethod(input: RequestInfo | URL, init?: RequestInit): string {
  if (init?.method) return init.method.toUpperCase();
  if (typeof input === "object" && "method" in input && input.method) {
    return String(input.method).toUpperCase();
  }
  return "GET";
}

function readSchema(headers: Headers): string {
  return (
    headers.get("Accept-Profile") ??
    headers.get("Content-Profile") ??
    headers.get("accept-profile") ??
    appConfig.defaultSchema
  );
}

export interface GuardedFetchOptions {
  /**
   * 把 `<baseUrl>/rest/v1` 前缀改写为该地址。
   * 浏览器里由 vite/nginx 反代完成（无需设置）；Node 契约测试里用它直连 PostgREST。
   */
  rewriteFrom?: string;
  rewriteTo?: string;
  /** 实际发包实现（测试注入用），默认 globalThis.fetch */
  fetchImpl?: typeof fetch;
}

/** 只读 + 日志包装的 fetch */
export function createGuardedFetch(options: GuardedFetchOptions = {}): typeof fetch {
  const doFetch = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  return async (input, init) => {
    let url = resolveUrl(input);
    if (options.rewriteFrom && options.rewriteTo) {
      url = url.replace(`${options.rewriteFrom}/rest/v1`, options.rewriteTo);
    }
    const method = resolveMethod(input, init);
    const headers = new Headers(init?.headers);

    // 抹掉 supabase-js 注入的鉴权与噪声头。
    // 注意：判断依据必须是 getExtraHeaders()（构建期 token **或** 运行时引用名），
    // 只看 appConfig.token 会在只用 VITE_PG_TOKEN_REF 时把 Authorization 一并删掉 ——
    // 那会让「凭据只存引用」这条路在数据面彻底失效。
    if (Object.keys(getExtraHeaders()).length === 0) headers.delete("authorization");
    for (const name of NOISE_HEADERS) headers.delete(name);

    const schema = readSchema(headers);

    if (appConfig.readOnly && method !== "GET" && method !== "HEAD") {
      const blockedId = requestLog.start({ method, url, schema });
      requestLog.finish(blockedId, { status: 403, error: "已拦截：只读模式" });
      throw new ReadOnlyViolationError(`${method} ${url}`);
    }

    // 项目中间件（可编程边界）：只观察已通过只读门禁的 GET/HEAD，抛错 = 拒绝。
    // 它在只读拦截**之后**运行，因此不存在「中间件放行写请求」的通道（铁律 2/3 优先）。
    try {
      await runRequestMiddlewares({ url, method, schema });
    } catch (error) {
      const blockedId = requestLog.start({ method, url, schema });
      requestLog.finish(blockedId, {
        status: 403,
        error: `已拦截：项目中间件拒绝（${error instanceof Error ? error.message : String(error)}）`,
      });
      throw error;
    }

    const logId = requestLog.start({ method, url, schema });
    const startedAt = Date.now();
    try {
      const response = await doFetch(url, { ...init, headers });
      requestLog.finish(logId, {
        status: response.status,
        durationMs: Date.now() - startedAt,
        error: response.ok ? undefined : `HTTP ${response.status}`,
      });
      return response;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      requestLog.finish(logId, { durationMs: Date.now() - startedAt, error: reason });
      throw error;
    }
  };
}

/**
 * 放开 supabase-js 的 schema 泛型：本平台需要运行时切换 schema，
 * 而库默认把 schema 收窄成字面量 "public"。
 */
export type AnySupabaseClient = SupabaseClient<any, any, any, any, any>;

export interface CreateSupabaseClientOptions extends GuardedFetchOptions {
  baseUrl?: string;
  key?: string;
  /** 额外请求头（如数据源级 `Authorization: Bearer <只读 JWT>`），优先级最高 */
  headers?: Record<string, string>;
}

export function createSupabaseClient(
  options: CreateSupabaseClientOptions = {},
): AnySupabaseClient {
  const baseUrl = (options.baseUrl ?? appConfig.supabaseUrl).replace(/\/+$/, "");
  return createClient(baseUrl, options.key ?? appConfig.supabaseKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    db: { schema: appConfig.defaultSchema },
    global: {
      // 占位空 Authorization：让 supabase-js 认为已显式指定，从而不再注入 Bearer <key>；
      // options.headers 优先（数据源级 JWT 从凭据引用解析而来）
      headers: {
        // 统一从 getExtraHeaders() 取：它同时支持构建期 token 与运行时引用名
        ...(Object.keys(getExtraHeaders()).length > 0
          ? getExtraHeaders()
          : { Authorization: "" }),
        ...(options.headers ?? {}),
      },
      fetch: createGuardedFetch({
        rewriteFrom: options.rewriteFrom ?? baseUrl,
        rewriteTo: options.rewriteTo,
        fetchImpl: options.fetchImpl,
      }),
    },
  }) as unknown as AnySupabaseClient;
}

export const supabase: AnySupabaseClient = createSupabaseClient();

/**
 * 取某个 schema 下的 postgrest-js 客户端。
 * `.schema()` 会让 postgrest-js 发送 `Accept-Profile: <schema>`（写请求则是 Content-Profile）。
 */
export function schemaClient(schema: string) {
  return supabase.schema(schema);
}

/** 展示用的 PostgREST 根地址 */
export function restBaseUrl(): string {
  return `${appConfig.supabaseUrl}/rest/v1`;
}
