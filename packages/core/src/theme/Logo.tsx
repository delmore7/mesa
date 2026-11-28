/**
 * 品牌位组件：logo 取值链的统一渲染（theming.md D5）。
 *
 * 取值优先级：theme logoUrl（内联图片）→ theme logo（emoji/短文本）
 * → 构建期 VITE_LOGO（OEM 静态部署）→ 主色 AppstoreOutlined 图标（现状兜底）。
 * 侧栏 logo 区、登录页、favicon 共用同一条链，不允许各自硬编码。
 */
import type { ReactElement } from "react";
import { AppstoreOutlined } from "@ant-design/icons";

import type { ThemeTokens } from "./tokens.ts";

function buildTimeLogo(): string | undefined {
  const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
  const value = env?.VITE_LOGO;
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function ModuLogo({
  tokens,
  size = 20,
  alt = "logo",
}: {
  tokens: ThemeTokens;
  size?: number;
  alt?: string;
}): ReactElement {
  if (tokens.brand.logoUrl) {
    return (
      <img
        src={tokens.brand.logoUrl}
        alt={alt}
        style={{ width: size, height: size, objectFit: "contain", flexShrink: 0, display: "block" }}
      />
    );
  }
  if (tokens.brand.logo) {
    return (
      <span style={{ fontSize: size, lineHeight: 1, flexShrink: 0 }}>{tokens.brand.logo}</span>
    );
  }
  const build = buildTimeLogo();
  if (build) {
    if (/^data:image\/(svg\+xml|png);base64,/.test(build)) {
      return <img src={build} alt={alt} style={{ width: size, height: size, objectFit: "contain", flexShrink: 0, display: "block" }} />;
    }
    return <span style={{ fontSize: size, lineHeight: 1, flexShrink: 0 }}>{build}</span>;
  }
  return <AppstoreOutlined style={{ fontSize: size, color: tokens.colors.primary, flexShrink: 0 }} />;
}
