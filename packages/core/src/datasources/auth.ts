/**
 * 凭据解析（纯函数）。
 *
 * 铁律 1 的延伸：**配置里只存引用，不存明文**。
 * 引用形式约定为环境变量名（如 `VITE_CRM_TOKEN`），运行时从 `import.meta.env` 读取；
 * 读不到就返回空（不报错、更不落库），由界面提示"未配置凭据"。
 */
import { tokenFor } from "./tokens.ts";
import type { DataSourceDescriptor } from "./types.ts";

/**
 * 读取凭据值，两段来源（都不落库）：
 *  1. **运行时注入**：宿主页面写入 `window.__MODU_ENV__[名]`（生产推荐：由 nginx/后端下发 env.js，
 *     改 token 不需要重新构建，token 也不进前端产物）
 *  2. **构建时**：`import.meta.env[名]`（如 .env 里的 VITE_*，与 VITE_PG_URL 同一套机制）
 */
function readEnv(name: string): { value?: string; from?: string } {
  const runtime = (globalThis as { __MODU_ENV__?: Record<string, string | undefined> }).__MODU_ENV__;
  const injected = runtime?.[name];
  if (injected && injected.length > 0) return { value: injected, from: `window.__MODU_ENV__.${name}` };

  const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
  const baked = env?.[name];
  if (baked && baked.length > 0) return { value: baked, from: `import.meta.env.${name}` };
  return {};
}

export interface ResolvedAuth {
  /** 是否解析到了凭据 */
  resolved: boolean;
  /** 请求头（直接可用的形式） */
  headers: Record<string, string>;
  /** 给界面看的说明 */
  note?: string;
}

/** 业务请求头名与前缀（OA 这类网关用 `token` 头、无前缀） */
export function authHeaderShape(descriptor: DataSourceDescriptor): { name: string; scheme: string } {
  return { name: descriptor.authHeaderName?.trim() || "Authorization", scheme: descriptor.authScheme ?? "Bearer " };
}

function headerFor(descriptor: DataSourceDescriptor, value: string): Record<string, string> {
  const { name, scheme } = authHeaderShape(descriptor);
  return { [name]: scheme ? `${scheme}${value}` : value };
}

/**
 * 异步解析凭据（tokenEndpoint 流程需要网络申请）。返回 {} 表示匿名。
 * 幂等且带缓存：token 在过期前会复用，不会每个请求都去申请。
 */
export async function resolveAuthHeaders(descriptor: DataSourceDescriptor): Promise<Record<string, string>> {
  const flow = descriptor.authFlow ?? (descriptor.apiKeyRef || descriptor.authRef ? "env" : "none");
  if (flow === "tokenEndpoint") {
    const token = await tokenFor(descriptor);
    return headerFor(descriptor, token);
  }
  const sync = resolveAuth(descriptor);
  return sync.headers;
}

export function resolveAuth(descriptor: DataSourceDescriptor): ResolvedAuth {
  const ref = descriptor.apiKeyRef?.trim() || descriptor.authRef?.trim();
  if (!ref) return { resolved: false, headers: {}, note: "未配置凭据引用（匿名访问）" };
  const { value, from } = readEnv(ref);
  if (!value) {
    return {
      resolved: false,
      headers: {},
      note: `凭据引用 ${ref} 未找到（可放在 window.__MODU_ENV__ 或构建期环境变量里；配置里不存明文）`,
    };
  }
  // 建议：token 本身应是**只读、最小权限、可短期轮换**的
  const { name, scheme } = authHeaderShape(descriptor);
  return {
    resolved: true,
    headers: { [name]: scheme ? `${scheme}${value}` : value },
    note: `已从 ${from} 读取凭据（${name}${scheme ? `: ${scheme.trim()}` : "（无前缀）"}，仅用于只读请求）`,
  };
}
