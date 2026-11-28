/**
 * 嵌入桥的宿主来源策略（AGENTS.md 2.3 v2.11 ⑥，补强铁律 8）。
 *
 * 单独成模块的原因不是分层洁癖：`embed.ts` 依赖 react 与 hash 路由，Node 侧门禁
 * （`npm run verify:shell` F 段）载不动它，而「未配置即禁用」这条安全口径必须能被
 * 机器守住——守不住的口径会退回「文档里写着、代码里漂着」。
 *
 * 旧口径是「`VITE_EMBED_PARENT_ORIGIN` 为空 = 不限制，且 targetOrigin 回退 `*`」。
 * 那等于把「默认配置」与「不安全」划等号：宿主忘记配置时，任意页面都能对它
 * `postMessage` 注入 `oct-modu:env`（这条通道用于传短期 token，凭据解析每请求读
 * `window.__MODU_ENV__`），也能收到子应用上报的路由与内容高度。
 * 现在这条通道**必须显式声明才存在**：没配置 = 只渲染、不收不发。
 */

export interface EmbedBridgePolicy {
  /** 桥是否存在：false = 既不接收也不上报（页面照常渲染） */
  enabled: boolean;
  /** 唯一宿主 origin；`enabled` 为真时必然非空且绝不等于 `*` */
  targetOrigin?: string;
  /** 禁用原因（只用于一次性告警，不是给业务分支用的开关） */
  disabledReason?: "unset" | "invalid";
}

/**
 * 严格单值校验：只接受**一个裸 origin**（协议 + 主机[:端口]，无路径/查询/片段、无多值、无通配）。
 * 刻意不支持逗号分隔的多值白名单——「多宿主」的实际形态是各自部署，
 * 单值让「配置了什么就等于发给了谁」可直接核对（`targetOrigin` 直接复用同一个字符串）。
 */
export function resolveEmbedBridgePolicy(raw: string | undefined): EmbedBridgePolicy {
  const value = (raw ?? "").trim();
  if (value === "") return { enabled: false, disabledReason: "unset" };
  if (value === "*") return { enabled: false, disabledReason: "invalid" };
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return { enabled: false, disabledReason: "invalid" };
    // URL.origin 会归一化默认端口（https://host:443 → https://host）；写了默认端口即非法形态
    if (url.origin !== value) return { enabled: false, disabledReason: "invalid" };
    return { enabled: true, targetOrigin: value };
  } catch {
    return { enabled: false, disabledReason: "invalid" };
  }
}

/** 配置值来源：运行期 `__MODU_ENV__` 优先于构建期 env（与凭据注入同一通道） */
export function parentOriginConfig(): string {
  const runtime =
    (typeof window !== "undefined"
      ? (window as unknown as { __MODU_ENV__?: Record<string, string> }).__MODU_ENV__
      : undefined) ?? {};
  const env =
    (import.meta as unknown as { env?: Record<string, string | undefined> }).env ??
    (typeof process !== "undefined" ? (process.env as Record<string, string | undefined>) : {});
  return (runtime.VITE_EMBED_PARENT_ORIGIN ?? env.VITE_EMBED_PARENT_ORIGIN ?? "").trim();
}

let warnedDisabled = false;

/** 仅供门禁/测试重置「只告警一次」的开关 */
export function resetEmbedBridgeWarning(): void {
  warnedDisabled = false;
}

/** 当前桥策略（每读现算：宿主可在运行时通过 `__MODU_ENV__` 补配） */
export function embedBridgePolicy(): EmbedBridgePolicy {
  const policy = resolveEmbedBridgePolicy(parentOriginConfig());
  if (!policy.enabled && !warnedDisabled) {
    warnedDisabled = true;
    // 只提示一次：这是「高度自适应/宿主注入没生效」最常见的静默原因，但告警不该刷屏
    console.warn(
      policy.disabledReason === "invalid"
        ? "[modu:embed] VITE_EMBED_PARENT_ORIGIN 形态非法（需单个裸 origin，如 https://host.example）：跨窗口通信桥已禁用"
        : "[modu:embed] 未配置 VITE_EMBED_PARENT_ORIGIN：跨窗口通信桥已禁用（只渲染，不收不发）",
    );
  }
  return policy;
}

/** 上报目标（只在 `enabled` 路径上调用——缺省禁用后不存在「回退 `*`」的分支） */
export function bridgeTargetOrigin(): string {
  return embedBridgePolicy().targetOrigin ?? "";
}

/** 入站来源校验：桥必须存在，且来源与配置逐字相等 */
export function isTrustedHost(origin: string): boolean {
  const policy = embedBridgePolicy();
  return policy.enabled && policy.targetOrigin === origin;
}
