/**
 * 应用配置（来自 .env，Vite 会静态注入 import.meta.env）。
 *
 * 数据链路使用 @refinedev/supabase（supabase-js -> postgrest-js）；
 * 元数据 introspection 使用自研的轻量 PostgREST 客户端。
 */

function parseList(value: string | undefined, fallback: string[]): string[] {
  if (!value) return fallback;
  const list = value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return list.length > 0 ? list : fallback;
}

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  return value === "true" || value === "1" || value === "yes";
}

function parseNumber(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Vite 注入的 env；在 Node（契约测试）里退化为 process.env 快照 */
const env: Record<string, string | undefined> =
  (import.meta as unknown as { env?: Record<string, string | undefined> }).env ??
  (typeof process !== "undefined" ? (process.env as Record<string, string | undefined>) : {});

export interface AppConfig {
  /** PostgREST 服务地址（introspection / 直接请求用），不带结尾斜杠 */
  pgUrl: string;
  /**
   * supabase-js 的 baseUrl。它会在后面拼 `/rest/v1`。
   * 默认同源（由 vite/nginx 反代到 PostgREST），避免 CORS 预检与额外配置。
   */
  supabaseUrl: string;
  /** supabase-js 要求的 key（对纯 PostgREST 无意义，仅占位；非空即可） */
  supabaseKey: string;
  /** 需要 introspection 的 schema 列表 */
  schemas: string[];
  defaultSchema: string;
  /** 是否允许写操作。默认 false —— 平台绝不改数据 */
  allowWrite: boolean;
  readOnly: boolean;
  /** 是否启用 casbin 前端权限控制（UX 级拦截）。默认 false */
  rbac: boolean;
  token?: string;
  /**
   * 默认数据源的**凭据引用名**（如 MODU_PG_TOKEN）。
   * 只存名字：值在运行时从 `window.__MODU_ENV__[名]`（推荐，宿主/后端注入）或构建期 env 读取。
   * 这样 token 不进前端产物、也不落本地数据库。
   */
  pgTokenRef?: string;
  /** 单次最大返回行数 */
  maxRows: number;
  /** 是否使用同源代理模式 */
  viaProxy: boolean;
}

export const appConfig: AppConfig = (() => {
  const pgUrl = (env.VITE_PG_URL as string | undefined) ?? "/pgrest";
  const allowWrite = parseBool(env.VITE_PG_ALLOW_WRITE as string | undefined, false);
  const token = (env.VITE_PG_TOKEN as string | undefined) || undefined;
  const browserOrigin = typeof window === "undefined" ? "http://localhost" : window.location.origin;
  const supabaseUrl = (env.VITE_SUPABASE_URL as string | undefined) || browserOrigin;
  return {
    pgUrl: pgUrl.replace(/\/+$/, ""),
    supabaseUrl: supabaseUrl.replace(/\/+$/, ""),
    supabaseKey: (env.VITE_SUPABASE_KEY as string | undefined) || "postgrest-anon-placeholder",
    schemas: parseList(env.VITE_PG_SCHEMAS as string | undefined, ["public", "ia_csc"]),
    defaultSchema: (env.VITE_PG_DEFAULT_SCHEMA as string | undefined) ?? "public",
    allowWrite,
    readOnly: !allowWrite,
    rbac: parseBool(env.VITE_PG_RBAC as string | undefined, false),
    token,
    pgTokenRef: (env.VITE_PG_TOKEN_REF as string | undefined) || undefined,
    maxRows: parseNumber(env.VITE_PG_MAX_ROWS as string | undefined, 1000),
    viaProxy: typeof window !== "undefined" && supabaseUrl === window.location.origin,
  };
})();

/**
 * 解析凭据（纯函数，便于在 Node 里断言）。
 *
 * 优先级：构建期 token > 运行时引用名。
 * 引用名先去 `window.__MODU_ENV__` 找，再退回构建期同名 env 键。
 */
export function resolveCredential(input: {
  /** 构建期 token（VITE_PG_TOKEN）。为空表示未配置 */
  token?: string;
  /** 凭据引用名（VITE_PG_TOKEN_REF），如 MODU_PG_TOKEN */
  ref?: string;
  /** 运行时注入表（window.__MODU_ENV__） */
  runtime?: Record<string, string | undefined>;
  /** 构建期环境表（import.meta.env），用于「引用名与 env 键同名」的场景 */
  env?: Record<string, string | undefined>;
}): { authorization?: string; source?: "build" | "runtime" | "env" } {
  if (input.token) return { authorization: `Bearer ${input.token}`, source: "build" };
  const ref = input.ref;
  if (!ref) return {};
  const fromRuntime = input.runtime?.[ref];
  if (fromRuntime) return { authorization: `Bearer ${fromRuntime}`, source: "runtime" };
  const fromEnv = input.env?.[ref];
  if (fromEnv) return { authorization: `Bearer ${fromEnv}`, source: "env" };
  return {};
}

/**
 * 附加到每个请求上的头（例如 Bearer Token）。
 *
 * 注意：**数据面（supabase/client.ts）也走这里**。
 * 曾经 client 只认 `appConfig.token`，导致「凭据只存引用」在数据面失效（401）。
 */
export function getExtraHeaders(): Record<string, string> {
  const resolved = resolveCredential({
    token: appConfig.token,
    ref: appConfig.pgTokenRef,
    runtime: (globalThis as { __MODU_ENV__?: Record<string, string | undefined> }).__MODU_ENV__,
    env: (import.meta as unknown as { env?: Record<string, string | undefined> }).env,
  });
  return resolved.authorization ? { Authorization: resolved.authorization } : {};
}
