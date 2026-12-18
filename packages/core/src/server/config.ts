/**
 * server 连接配置与 JWT 令牌管理（server-runtime.md 的浏览器消费端）。
 *
 * studio / workbench 共用。server 地址来源（优先序）：
 *   ① URL 参数 `?server=<baseUrl>`（运行期选择实例；同一份前端可指向不同 serve）
 *   ② `window.__MODU_SERVER_URL__`（宿主注入 / 发布产物内联）
 *   ③ `import.meta.env.VITE_MODU_SERVER_URL`（构建期 env）
 *   ④ 缺省空 = 未连接 server（纯浏览器模式，代理 provider 不可用）。
 *
 * appId（应用标识）与 projectId（项目目录 id）是两件事：appId 由 `?app=` 给出，
 * 用于「同一份前端连哪个应用实例」的显式选择；缺省 null（单应用兼容）。
 *
 * JWT 存 sessionStorage（会话级——刷新后重登；refresh 机制后继）。
 */
import { configureProxyServer } from "../datasources/proxyProvider.ts";

const TOKEN_KEY = "modu_server_jwt";

export interface ServerConfig {
  serverUrl: string;
}

/** server 地址的来源，用于启动日志与自检展示（不猜、不静默） */
export type ServerUrlSource = "query" | "window" | "env" | "none";

export interface ResolvedServerUrl {
  url: string;
  source: ServerUrlSource;
  /** `?app=<id>`：显式选择应用实例；缺省 null = 单应用兼容 */
  appId: string | null;
}

export interface ServerUrlInput {
  /** `window.location.search`（含 `?`） */
  search?: string;
  /** 等价于 `window.__MODU_SERVER_URL__` */
  injected?: unknown;
  /** 等价于 `import.meta.env.VITE_MODU_SERVER_URL` */
  env?: string | undefined;
}

/** 纯函数：四路优先序解析 server 地址（可单测，不读全局） */
export function resolveServerUrl(input: ServerUrlInput = {}): ResolvedServerUrl {
  const search = input.search ?? "";
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const appId = params.get("app");
  const fromQuery = params.get("server");
  if (fromQuery) return { url: trimUrl(fromQuery), source: "query", appId };
  if (typeof input.injected === "string" && input.injected) {
    return { url: trimUrl(input.injected), source: "window", appId };
  }
  if (input.env) return { url: trimUrl(input.env), source: "env", appId };
  return { url: "", source: "none", appId };
}

function trimUrl(value: string): string {
  return value.replace(/\/+$/, "");
}

/** 浏览器侧取全局输入；`?server=` 即时生效，不需要重构建 */
export function resolveBrowserServerUrl(): ResolvedServerUrl {
  if (typeof window === "undefined") return { url: "", source: "none", appId: null };
  let env: string | undefined;
  try {
    env = (import.meta.env as Record<string, string | undefined>).VITE_MODU_SERVER_URL;
  } catch { /* 非 Vite 环境 */ }
  return resolveServerUrl({
    search: window.location.search,
    injected: (window as unknown as Record<string, unknown>).__MODU_SERVER_URL__,
    env,
  });
}

let configuredUrl = "";
let configuredAppId: string | null = null;
let configuredSource: ServerUrlSource = "none";
/**
 * 服务端是否处于「认证关闭」的本地开发态（`MODU_AUTH_DISABLED=1`）。
 *
 * 为什么要探测：serve 在关闭认证时仍然合法工作（actor 走显式头/兜底），但前端若照旧
 * 要求 token，就会把开发/端到端验证堵在登录页——而登录页在无 IAM 的项目里根本登不进去。
 * 只有服务端**自己声明** authDisabled 时才跳过登录门，不靠前端猜。
 */
let serverAuthDisabled = false;

/** 启动时调用：发现 server 地址并注入 proxy provider（未配置 = 纯浏览器模式） */
export function initServerConnection(): boolean {
  const resolved = resolveBrowserServerUrl();
  configuredUrl = resolved.url;
  configuredAppId = resolved.appId;
  configuredSource = resolved.source;
  if (configuredUrl) {
    configureProxyServer({ serverUrl: configuredUrl, appId: configuredAppId, getToken: () => getToken() });
    return true;
  }
  return false;
}

/** 服务端是否声明「认证已关闭」（仅开发态）；未连接或探测失败一律 false（按需登录处理） */
export function isServerAuthDisabled(): boolean {
  return serverAuthDisabled;
}

/**
 * 探测服务端的认证档位（`GET /health` → authDisabled）。
 * 失败不抛：探测不到就当"需要登录"，安全默认。
 */
export async function probeServerAuth(): Promise<boolean> {
  if (!configuredUrl) {
    serverAuthDisabled = false;
    return false;
  }
  try {
    const response = await fetch(`${configuredUrl}/health`, { signal: AbortSignal.timeout(3000) });
    if (!response.ok) return serverAuthDisabled;
    const payload = (await response.json()) as { authDisabled?: unknown };
    serverAuthDisabled = payload.authDisabled === true;
    return serverAuthDisabled;
  } catch {
    serverAuthDisabled = false;
    return false;
  }
}

/** 当前连接信息（界面自检 / 排障用；未连接时 url 为空串、source=none） */
export function getServerBinding(): { url: string; appId: string | null; source: ServerUrlSource } {
  return { url: configuredUrl, appId: configuredAppId, source: configuredSource };
}

export function isServerMode(): boolean {
  return configuredUrl !== "";
}

export function getServerUrl(): string {
  return configuredUrl;
}

export function getToken(): string | undefined {
  try { return sessionStorage.getItem(TOKEN_KEY) ?? undefined; } catch { return undefined; }
}

export function setToken(token: string): void {
  try { sessionStorage.setItem(TOKEN_KEY, token); } catch { /* 无 sessionStorage */ }
}

export function clearToken(): void {
  try { sessionStorage.removeItem(TOKEN_KEY); } catch { /* */ }
}

/**
 * 登录：POST /api/auth/login → 存 token。
 *
 * 回 `mustChangePassword` 是因为服务端会在「管理员刚重置过口令」时把这个标记带出来
 * （首登/重置引导）。登录本身不因此失败——阻断会让忘了新口令的人连改口令的入口都到不了。
 */
export interface DemoLoginAccount {
  username: string;
  nickname?: string;
  role: string;
  note: string;
}

export interface DemoLoginHints {
  enabled: boolean;
  password: string;
  defaultUsername: string;
  accounts: DemoLoginAccount[];
}

/**
 * 演示登录提示（公开端点，登录前调用）：只有项目带 `.modu/demo-login.json` 才返回账号列表。
 * 普通/生产项目返回 enabled:false；网络不可达也静默停用，不影响正常登录。
 */
export async function fetchDemoAccounts(): Promise<DemoLoginHints> {
  const empty: DemoLoginHints = { enabled: false, password: "", defaultUsername: "", accounts: [] };
  try {
    const response = await fetch(`${configuredUrl}/api/auth/demo-accounts`, { headers: { accept: "application/json" } });
    if (!response.ok) return empty;
    const data = (await response.json().catch(() => ({}))) as Partial<DemoLoginHints>;
    if (!data || data.enabled !== true || !Array.isArray(data.accounts)) return empty;
    const accounts = data.accounts
      .filter((item): item is DemoLoginAccount => Boolean(item) && typeof item.username === "string" && item.username !== "")
      .map((item) => ({
        username: item.username,
        ...(typeof item.nickname === "string" && item.nickname ? { nickname: item.nickname } : {}),
        role: typeof item.role === "string" ? item.role : "",
        note: typeof item.note === "string" ? item.note : "",
      }));
    if (accounts.length === 0) return empty;
    return {
      enabled: true,
      password: typeof data.password === "string" ? data.password : "",
      defaultUsername: typeof data.defaultUsername === "string" ? data.defaultUsername : accounts[0].username,
      accounts,
    };
  } catch {
    return empty;
  }
}

export async function login(
  username: string,
  password: string,
): Promise<{ ok: boolean; error?: string; mustChangePassword?: boolean }> {
  const response = await fetch(`${configuredUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    return { ok: false, error: body.error ?? `HTTP ${response.status}` };
  }
  const data = (await response.json()) as { token: string; mustChangePassword?: boolean };
  setToken(data.token);
  return { ok: true, mustChangePassword: data.mustChangePassword === true };
}

/**
 * 自助改口令：PUT /api/auth/password（要验旧口令）。
 *
 * 成功后服务端会换发一枚 token（`updated_at` 前移会让旧 token 因「改口令即失效」被拒），
 * 这里立刻替换掉 sessionStorage 里的那枚——否则用户改完口令下一次请求就是 401。
 */
export async function changePassword(currentPassword: string, newPassword: string): Promise<{ ok: boolean; error?: string }> {
  const response = await serverFetch("/api/auth/password", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ currentPassword, newPassword }),
  });
  const data = (await response.json().catch(() => ({}))) as { token?: string; error?: { message?: string } };
  if (!response.ok) return { ok: false, error: data.error?.message ?? `HTTP ${response.status}` };
  if (typeof data.token === "string") setToken(data.token);
  return { ok: true };
}

/** 带认证的 fetch（server 端点通用调用；401 时清 token 触发重登） */
export async function serverFetch(url: string, init?: RequestInit): Promise<Response> {
  const token = getToken();
  const headers: Record<string, string> = { ...(init?.headers as Record<string, string> | undefined) };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(url.startsWith("/") ? `${configuredUrl}${url}` : url, { ...init, headers });
  if (response.status === 401) clearToken();
  return response;
}
