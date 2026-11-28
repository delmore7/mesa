/**
 * TokenManager：向**显式配置的授权端点**申请/刷新 token，并缓存到过期前。
 *
 * ⚠️ AGENTS.md 的窄例外（唯一允许的非 GET 数据源请求）：
 *   只允许 POST 到数据源配置里**显式声明的授权端点**，用于**认证**；
 *   不得携带任何业务数据，不得向其它地址发写请求。业务数据请求仍然只发 GET。
 *
 * 🔐 设计约束：
 *   - 授权端点默认必须**同源**（跨域需显式 allowCrossOriginAuth）——阻止把凭据发到第三方
 *   - appid/secret 这类凭据**不进前端**：应由同源后端代理持有（前端只调代理）
 *   - token 只存在内存缓存里，不写配置、不写本地数据库、不打印日志
 */
import type { DataSourceDescriptor } from "./types.ts";

interface CachedToken {
  value: string;
  expiresAt: number;
}

const cache = new Map<string, CachedToken>();
const inflight = new Map<string, Promise<string>>();

/** 解析时效：响应里的 expires_in / expire / ttl（秒），否则用配置值，最后兜底 5 分钟 */
function ttlMs(body: unknown, fallbackSeconds: number): number {
  const record = (body ?? {}) as Record<string, unknown>;
  for (const key of ["expires_in", "expire", "expiresIn", "ttl"]) {
    const value = Number(record[key]);
    if (Number.isFinite(value) && value > 0) return value * 1000;
  }
  return Math.max(30, fallbackSeconds) * 1000;
}

function pickToken(body: unknown, field: string): string | undefined {
  if (typeof body === "string" && body.trim()) return body.trim();
  const record = (body ?? {}) as Record<string, unknown>;
  const candidates = [field, "token", "access_token", "accessToken", "data"];
  for (const key of candidates) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    // 某些网关把 token 再包一层：{ data: { token: "..." } }
    if (value && typeof value === "object") {
      const nested = (value as Record<string, unknown>)[field];
      if (typeof nested === "string" && nested.trim()) return nested.trim();
    }
  }
  return undefined;
}

async function requestToken(descriptor: DataSourceDescriptor): Promise<string> {
  const endpoint = descriptor.tokenEndpoint?.trim();
  if (!endpoint) throw new Error(`数据源 ${descriptor.id} 未配置授权端点（tokenEndpoint）`);

  const url = new URL(endpoint, typeof window === "undefined" ? "http://localhost" : window.location.origin);
  const sameOrigin = url.origin === (typeof window === "undefined" ? url.origin : window.location.origin);
  if (!sameOrigin && !descriptor.allowCrossOriginAuth) {
    throw new Error(
      `授权端点 ${endpoint} 与当前站点不同源；为避免凭据外泄，请改用同源代理，或显式开启 allowCrossOriginAuth`,
    );
  }

  const method = descriptor.tokenMethod ?? "POST";
  if (method !== "POST" && method !== "GET") {
    throw new Error(`授权端点只支持 GET/POST（当前 ${method}）`);
  }

  const headers: Record<string, string> = { Accept: "application/json" };
  for (const [name, value] of Object.entries(descriptor.tokenHeaders ?? {})) {
    // 值可以是环境变量引用（${VAR}），同样不落明文
    const match = value.match(/^\$\{(\w+)\}$/);
    const injected = (globalThis as { __MODU_ENV__?: Record<string, string | undefined> }).__MODU_ENV__;
    headers[name] = match ? (injected?.[match[1]] ?? "") : value;
  }

  // ⚠️ 唯一允许的非 GET 请求：仅认证端点
  const response = await fetch(url.toString(), {
    method,
    headers,
    body: method === "POST" && descriptor.tokenBody ? descriptor.tokenBody : undefined,
  });
  if (!response.ok) {
    throw new Error(`授权端点返回 HTTP ${response.status}（${endpoint}）`);
  }
  const text = await response.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* 非 JSON 时按纯文本 token 处理（与 OA 的兼容做法一致） */
  }
  const token = pickToken(parsed, descriptor.tokenField ?? "token");
  if (!token) throw new Error(`授权端点响应里找不到 token 字段（期望 ${descriptor.tokenField ?? "token"}）`);

  const ttl = ttlMs(parsed, descriptor.tokenTtlSeconds ?? 300);
  cache.set(descriptor.id, { value: token, expiresAt: Date.now() + ttl });
  return token;
}

/** 取 token（带缓存与并发去重） */
export async function tokenFor(descriptor: DataSourceDescriptor): Promise<string> {
  const cached = cache.get(descriptor.id);
  // 提前 10 秒刷新，避免边界过期
  if (cached && cached.expiresAt - 10_000 > Date.now()) return cached.value;

  const running = inflight.get(descriptor.id);
  if (running) return running;

  const task = requestToken(descriptor).finally(() => inflight.delete(descriptor.id));
  inflight.set(descriptor.id, task);
  return task;
}

/** 手工失效（改了配置/排查时用） */
export function invalidateToken(dataSourceId: string): void {
  cache.delete(dataSourceId);
}

export function cachedTokenInfo(dataSourceId: string): { cached: boolean; expiresInMs?: number } {
  const cached = cache.get(dataSourceId);
  return cached ? { cached: true, expiresInMs: cached.expiresAt - Date.now() } : { cached: false };
}
