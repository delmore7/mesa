/**
 * PostgREST HTTP 客户端：负责 schema 头、Range/计数、错误归一化。
 *
 * 只读安全由上层 dataProvider 保证；本层额外提供一个
 * `assertSafeMethod` 钩子，禁止非幂等方法穿透。
 */
import { renderQueryString, type QueryPair } from "./query.ts";
import { requestLog } from "./requestLog.ts";

export interface PostgrestClientOptions {
  /** 形如 https://host/pgrest （不带结尾斜杠） */
  apiUrl: string;
  /** 资源名不带 schema 前缀时使用的默认 schema */
  defaultSchema?: string;
  /** 每次请求动态附加的请求头（如 Bearer Token） */
  getHeaders?: () => Record<string, string> | Promise<Record<string, string>>;
  /** 自定义 fetch（测试注入用） */
  fetchImpl?: typeof fetch;
  /** 拦截钩子：返回错误信息则阻止请求 */
  guard?: (input: { method: string; url: string; schema: string }) => void;
}

export interface PostgrestRequest {
  method?: "GET" | "POST" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";
  /** schema（对应 Accept-Profile / Content-Profile） */
  schema?: string;
  /** `col=eq.x` 形式的查询对，或已拼好的 query string */
  query?: QueryPair[] | string;
  body?: unknown;
  headers?: Record<string, string>;
  prefer?: string[];
  accept?: string;
  signal?: AbortSignal;
}

export interface PostgrestResult<T> {
  data: T;
  status: number;
  /** 原始 Content-Range 响应头 */
  contentRange: string | null;
  /** 从 Content-Range 解析出的总行数（count=exact 时可用） */
  total: number | null;
  /** 最终请求的完整 URL */
  url: string;
  /** 实际发送的关键请求头（调试/教学展示用） */
  requestHeaders: Record<string, string>;
}

export class PostgrestError extends Error {
  status: number;
  /** refine 的 HttpError 约定字段 */
  statusCode: number;
  code?: string;
  details?: unknown;
  hint?: string;
  url?: string;
  body?: unknown;

  constructor(init: {
    message: string;
    status: number;
    code?: string;
    details?: unknown;
    hint?: string;
    url?: string;
    body?: unknown;
  }) {
    super(init.message);
    this.name = "PostgrestError";
    this.status = init.status;
    this.statusCode = init.status;
    this.code = init.code;
    this.details = init.details;
    this.hint = init.hint;
    this.url = init.url;
    this.body = init.body;
  }
}

/** 只读模式下拦截写操作时抛出的错误 */
export class ReadOnlyViolationError extends Error {
  statusCode = 403;

  constructor(action: string) {
    super(
      `已阻止「${action}」：平台运行在只读模式（VITE_PG_ALLOW_WRITE=false），不会向远端数据库写入任何数据。`,
    );
    this.name = "ReadOnlyViolationError";
  }
}

export function normalizeApiUrl(apiUrl: string): string {
  return apiUrl.replace(/\/+$/, "");
}

/** 解析 Content-Range，如 `0-19/1234`、`x-y/1234`、`0-0/1`（无行时形如 `*&#47;1234`） */
export function parseContentRangeTotal(header: string | null): number | null {
  if (!header) return null;
  const afterSlash = header.split("/")[1];
  if (!afterSlash) return null;
  const total = Number.parseInt(afterSlash.trim(), 10);
  return Number.isFinite(total) ? total : null;
}

const JSON_CONTENT_TYPES = ["application/json", "application/vnd.pgrst.object+json"];

function wantsJson(accept: string | undefined): boolean {
  if (!accept) return true;
  return JSON_CONTENT_TYPES.some((type) => accept.includes(type)) || accept.includes("+json");
}

export class PostgrestClient {
  readonly apiUrl: string;
  readonly defaultSchema: string;
  private readonly getHeaders:
    | (() => Record<string, string> | Promise<Record<string, string>>)
    | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly guard:
    | ((input: { method: string; url: string; schema: string }) => void)
    | undefined;

  constructor(options: PostgrestClientOptions) {
    this.apiUrl = normalizeApiUrl(options.apiUrl);
    this.defaultSchema = options.defaultSchema ?? "public";
    this.getHeaders = options.getHeaders;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.guard = options.guard;
  }

  /** 拼接资源 URL：路径可以是 `table`，也可以是 `schema.table` / 任意子路径 */
  buildUrl(path: string, query?: QueryPair[] | string): string {
    const cleanPath = path.replace(/^\/+/, "");
    const queryString = Array.isArray(query) ? renderQueryString(query) : (query ?? "");
    const base = `${this.apiUrl}/${cleanPath}`;
    return queryString ? `${base}?${queryString}` : base;
  }

  async request<T = unknown>(path: string, request: PostgrestRequest = {}): Promise<PostgrestResult<T>> {
    const method = request.method ?? "GET";
    const schema = request.schema ?? this.defaultSchema;
    const url = this.buildUrl(path, request.query);

    // 只读拦截钩子：被拦截的请求不会出网，但会记录在请求日志里
    try {
      this.guard?.({ method, url, schema });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const blockedId = requestLog.start({ method, url, schema });
      requestLog.finish(blockedId, { error: `已拦截：${reason}`, status: 403 });
      throw error;
    }

    const headers: Record<string, string> = {
      // PostgREST：读用 Accept-Profile，写用 Content-Profile
      ...(method === "GET" || method === "HEAD"
        ? { "Accept-Profile": schema }
        : { "Content-Profile": schema, "Accept-Profile": schema }),
      ...(request.headers ?? {}),
    };

    if (request.accept) headers["Accept"] = request.accept;
    if (request.prefer && request.prefer.length > 0) {
      headers["Prefer"] = request.prefer.join(",");
    }
    if (request.body !== undefined) headers["Content-Type"] = "application/json";

    const extra = this.getHeaders ? await this.getHeaders() : undefined;
    if (extra) Object.assign(headers, extra);

    const logId = requestLog.start({ method, url, schema });
    const startedAt = Date.now();

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        body: request.body === undefined ? undefined : JSON.stringify(request.body),
        signal: request.signal,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      requestLog.finish(logId, { durationMs: Date.now() - startedAt, error: reason });
      throw new PostgrestError({
        message: `网络错误：无法访问 ${url}（${reason}）`,
        status: 0,
        url,
      });
    }

    const text = await response.text();
    const contentRange = response.headers.get("Content-Range");
    const total = parseContentRangeTotal(contentRange);
    requestLog.finish(logId, {
      status: response.status,
      durationMs: Date.now() - startedAt,
      error: response.ok ? undefined : text.slice(0, 200),
    });

    if (!response.ok) {
      throw this.toError({ response, text, url });
    }

    let data: unknown = null;
    if (text.length > 0) {
      if (wantsJson(headers["Accept"])) {
        try {
          data = JSON.parse(text) as unknown;
        } catch {
          data = text;
        }
      } else {
        data = text;
      }
    } else if (method === "GET" && wantsJson(headers["Accept"])) {
      data = (headers["Accept"] ?? "").includes("object") ? null : [];
    }

    return {
      data: data as T,
      status: response.status,
      contentRange,
      total,
      url,
      requestHeaders: headers,
    };
  }

  async get<T = unknown>(
    path: string,
    request: Omit<PostgrestRequest, "method" | "body"> = {},
  ): Promise<PostgrestResult<T>> {
    return this.request<T>(path, { ...request, method: "GET" });
  }

  private toError(input: { response: Response; text: string; url: string }): PostgrestError {
    const { response, text, url } = input;
    let payload: Record<string, unknown> | undefined;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      /* 非 JSON 响应 */
    }

    const message =
      (typeof payload?.message === "string" && payload.message) ||
      (text ? text.slice(0, 300) : response.statusText) ||
      "PostgREST 请求失败";

    return new PostgrestError({
      message: `[${response.status}] ${message}`,
      status: response.status,
      code: typeof payload?.code === "string" ? payload.code : undefined,
      details: payload?.details ?? undefined,
      hint: typeof payload?.hint === "string" ? payload.hint : undefined,
      url,
      body: payload ?? text,
    });
  }
}
