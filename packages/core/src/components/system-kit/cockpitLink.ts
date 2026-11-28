/**
 * 驾驶舱权限矩阵的深链（P2，2026-11-04）。
 *
 * 为什么需要"地址来源"而不是写死一个 URL：workbench 可能跑在客户环境，
 * 驾驶舱是实施人员本机的回环 sidecar。只有本机访问（127.0.0.1/localhost）且
 * 未显式配置时才用默认端口；其它情况宁可不出链接，也不把人带到错误的地址。
 *
 * 优先级：`window.__MODU_COCKPIT_URL__`（宿主注入）→ `VITE_COCKPIT_URL`（构建期）→
 * 本机默认（dev 5191 / sidecar 5190）。全部缺失或非法 → undefined，页面显示文字指引。
 */
export function cockpitPermissionsUrl(): string | undefined {
  if (typeof window === "undefined") return undefined;

  const injected = (window as unknown as { __MODU_COCKPIT_URL__?: unknown }).__MODU_COCKPIT_URL__;
  const env = (import.meta.env as Record<string, string | undefined>).VITE_COCKPIT_URL;
  const loopback = ["127.0.0.1", "localhost", "::1"].includes(window.location.hostname);
  const configured = typeof injected === "string" && injected.trim() ? injected.trim() : env?.trim();
  const base =
    configured ||
    (loopback ? (import.meta.env.DEV ? "http://127.0.0.1:5191" : "http://127.0.0.1:5190") : undefined);
  if (!base) return undefined;

  try {
    const url = new URL(base);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return `${url.toString().replace(/\/$/, "")}/#/permissions`;
  } catch {
    return undefined;
  }
}
