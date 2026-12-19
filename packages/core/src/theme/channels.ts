/**
 * 主题双通道的纯映射（theming.md D1）：ThemeTokens → antd theme / CSS 变量 / favicon。
 *
 * 必须保持 **Node 可 import**（verify:theme 直接断言两通道同源），
 * 所以这里不碰 React、不碰 document —— 浏览器副作用在 apply.tsx。
 */
import type { ThemeConfig } from "antd";

import type { ThemeTokens } from "./tokens.ts";

/** 通道 ①：antd token（与现状等价的最小映射面，antd 派生色交给 seed 算法） */
export function buildAntdTheme(tokens: ThemeTokens): ThemeConfig {
  return {
    token: {
      colorPrimary: tokens.colors.primary,
      colorSuccess: tokens.colors.success,
      colorWarning: tokens.colors.warning,
      colorError: tokens.colors.error,
      colorInfo: tokens.colors.info,
      colorBgLayout: tokens.surfaces.layoutBg,
      colorBgContainer: tokens.surfaces.containerBg,
      // 分隔线用 colorBorderSecondary（= colorSplit，#f0f0f0）。
      // **不能写 colorBorder**：antd 默认 #d9d9d9，改了会连输入框/卡片边框一起变色。
      colorBorderSecondary: tokens.surfaces.border,
      borderRadius: tokens.radius,
      fontFamily: tokens.typography.uiFont,
      fontSize: tokens.typography.baseSize,
    },
    components: {
      Layout: {
        headerBg: tokens.surfaces.headerBg,
        siderBg: tokens.surfaces.siderBg,
        bodyBg: tokens.surfaces.layoutBg,
        headerHeight: tokens.layout.headerHeight,
        headerPadding: 20,
      },
    },
  };
}

/** 通道 ②：CSS 变量。物料与 styles.css 只允许读这些名字，不 import 主题模块（D2） */
export function cssVariablesOf(tokens: ThemeTokens): Record<string, string> {
  return {
    "--modu-primary": tokens.colors.primary,
    "--modu-success": tokens.colors.success,
    "--modu-warning": tokens.colors.warning,
    "--modu-error": tokens.colors.error,
    "--modu-info": tokens.colors.info,
    "--modu-bg-layout": tokens.surfaces.layoutBg,
    "--modu-bg-container": tokens.surfaces.containerBg,
    "--modu-bg-sider": tokens.surfaces.siderBg,
    "--modu-bg-header": tokens.surfaces.headerBg,
    "--modu-border": tokens.surfaces.border,
    "--modu-text": tokens.text.primary,
    "--modu-text-secondary": tokens.text.secondary,
    "--modu-text-tertiary": tokens.text.tertiary,
    "--modu-radius": `${tokens.radius}px`,
    "--modu-code-bg": tokens.codeBg,
    "--modu-code-border": tokens.codeBorder,
    "--modu-login-bg": tokens.loginBg,
    "--modu-font-ui": tokens.typography.uiFont,
    "--modu-font-display": tokens.typography.displayFont,
    "--modu-font-mono": tokens.typography.monoFont,
    "--modu-base-size": `${tokens.typography.baseSize}px`,
    "--modu-sider-width": `${tokens.layout.siderWidth}px`,
    "--modu-header-height": `${tokens.layout.headerHeight}px`,
    "--modu-content-padding": `${tokens.layout.contentPadding}px`,
    "--modu-shadow": tokens.shadow === "sm" ? "0 1px 2px rgba(0, 0, 0, 0.06)" : tokens.shadow === "md" ? "0 2px 8px rgba(0, 0, 0, 0.08)" : "none",
    "--modu-font-size-sm": `${Math.max(10, tokens.typography.baseSize - 2)}px`,
    "--modu-font-size-lg": `${tokens.typography.baseSize + 4}px`,
  };
}

function escapeXml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
}

/** 文本/emoji → 圆角方块徽章 SVG（favicon 与「内置标识」共用；主色可变） */
export function svgBadgeUrl(text: string, background: string): string {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">` +
    `<rect width="32" height="32" rx="7" fill="${background}"/>` +
    `<text x="16" y="21.5" font-size="15" font-weight="600" text-anchor="middle" fill="#ffffff" ` +
    `font-family="-apple-system,Segoe UI,PingFang SC,sans-serif">${escapeXml(text)}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

/** OEM 静态部署的构建期 logo（VITE_LOGO：data URL 或短文本） */
export function buildTimeLogo(): string | undefined {
  const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
  const value = env?.VITE_LOGO;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** favicon 取值链：theme logoUrl → 构建期 VITE_LOGO → theme logo 文本 → 内置标识（随主色） */
export function faviconHref(tokens: ThemeTokens): string {
  if (tokens.brand.logoUrl) return tokens.brand.logoUrl;
  const build = buildTimeLogo();
  if (build) return /^data:image\//.test(build) ? build : svgBadgeUrl(build, tokens.colors.primary);
  if (tokens.brand.logo) return svgBadgeUrl(tokens.brand.logo, tokens.colors.primary);
  return svgBadgeUrl("M", tokens.colors.primary);
}
