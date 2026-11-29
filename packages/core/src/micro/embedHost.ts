/**
 * modu 作**宿主**侧的嵌入桥（M4/L19，workflow-binding.md §10.1 / 铁律 8）。
 *
 * 与 `micro/embed.ts`（modu 作**子应用**被嵌入）方向相反：这里由 modu 页面里的
 * `Embed` 物料承载外部系统（工作流待办工作台等），受控地向可信来源投递会话凭据。
 *
 * 协议（`oct-modu-embed:*` 子→宿主、`oct-modu-host:*` 宿主→子）：
 *  - 子 → 宿主：`oct-modu-embed:ready`（握手）、`oct-modu-embed:height`（高度上报）、
 *    `oct-modu-embed:event`（语义事件回传：`{ name, payload }`，宿主侧再按契约 emit）
 *  - 宿主 → 子：`oct-modu-host:token`（`auth: "modu-session"` 时，收到 ready 后投一次）
 *
 * 纪律（违反即不投/不收，安全断言 §8 验收 5）：
 *  - `allowDomains` 逐字比对 `event.origin`——不允许 `*`、不允许后缀/包含匹配；
 *  - `postMessage` 的 targetOrigin 永远是**经验证的具体 origin**，绝不用 `*`；
 *  - token 只经 postMessage，不落 URL、不进 iframe 的 src/query；
 *  - 未注册 tokenProvider 或取不到 token → 不投（渲染降级，子应用自己呈现未登录），
 *    绝不为「让嵌入好看」伪造凭据。
 *
 * 纯函数层（无 React）：门禁在 Node 下直接 import 断言，不为验证拖进 .tsx。
 */

/** 子 → 宿主的消息类型（握手 / 高度上报 / 语义事件回传） */
export const EMBED_TO_HOST = ["oct-modu-embed:ready", "oct-modu-embed:height", "oct-modu-embed:event"] as const;
/** 宿主 → 子的消息类型（凭据投递） */
export const HOST_TO_EMBED = ["oct-modu-host:token"] as const;

/** 宿主侧会话凭据来源（workbench 启动时注册：`() => getToken()`；缺省无人注册 = 不投） */
export type EmbedTokenProvider = () => string | undefined;

let tokenProvider: EmbedTokenProvider | undefined;

/** 注册凭据来源（幂等覆盖；workbench main.tsx 调一次，物料渲染时惰性调用） */
export function registerEmbedTokenProvider(provider: EmbedTokenProvider): void {
  tokenProvider = provider;
}

/** 取当前会话凭据；未注册/抛错一律 undefined（投递侧降级，不抛） */
export function resolveEmbedToken(): string | undefined {
  try {
    return tokenProvider?.();
  } catch {
    return undefined;
  }
}

/**
 * 白名单条目形态校验：必须是 http(s) 绝对 origin（scheme://host[:port]），
 * 无路径/查询/哈希/用户信息，任何位置出现 `*` 都拒（通配 = 关掉来源校验）。
 * 返回归一后的 origin 字符串（postMessage 的 targetOrigin 就用它），非法返回 null。
 */
export function normalizeEmbedDomain(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.includes("*")) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username !== "" || url.password !== "") return null;
  if ((url.pathname !== "" && url.pathname !== "/") || url.search !== "" || url.hash !== "") return null;
  return url.origin;
}

/** 事件来源是否在白名单内（逐字比对，无通配无后缀） */
export function isAllowedOrigin(origin: string, allowDomains: readonly string[]): boolean {
  if (typeof origin !== "string" || origin === "" || origin === "null") return false;
  return allowDomains.some((domain) => {
    const normalized = normalizeEmbedDomain(domain);
    return normalized !== null && normalized === origin;
  });
}

/** 宿主 → 子：凭据消息（只经 postMessage 通道，不落 URL） */
export function embedTokenMessage(token: string): { type: (typeof HOST_TO_EMBED)[number]; token: string } {
  return { type: "oct-modu-host:token", token };
}

/** 子 → 宿主：ready 握手 */
export function isEmbedReadyMessage(data: unknown): boolean {
  return typeof data === "object" && data !== null && (data as Record<string, unknown>).type === "oct-modu-embed:ready";
}

/** 子 → 宿主：高度上报（非法形状返回 null，不采纳） */
export function readEmbedHeight(data: unknown): number | null {
  if (typeof data !== "object" || data === null) return null;
  const record = data as Record<string, unknown>;
  if (record.type !== "oct-modu-embed:height") return null;
  const height = record.height;
  return typeof height === "number" && Number.isFinite(height) && height >= 120 && height <= 4000 ? height : null;
}


/** 子 → 宿主：语义事件（如设计器 saved）。形状非法返回 null，宿主不 emit。 */
export function readEmbedEvent(data: unknown): { name: string; payload: Record<string, unknown> } | null {
  if (typeof data !== "object" || data === null) return null;
  const record = data as Record<string, unknown>;
  if (record.type !== "oct-modu-embed:event") return null;
  if (typeof record.name !== "string" || record.name.trim() === "") return null;
  const payload = record.payload;
  if (payload !== undefined && (typeof payload !== "object" || payload === null || Array.isArray(payload))) return null;
  return { name: record.name, payload: (payload as Record<string, unknown>) ?? {} };
}
