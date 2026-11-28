/**
 * 主题副作用层（浏览器专用）：把 token 下发到 document + React 生命周期。
 *
 * 纯映射在 channels.ts（Node 可测）；这里只做「往 document 上写」和 hook。
 */
import { useEffect } from "react";

import { productBrand } from "./brand.ts";
import { useTheme } from "./store.ts";
import { cssVariablesOf, faviconHref } from "./channels.ts";
import type { ThemeTokens } from "./tokens.ts";

export { buildAntdTheme, cssVariablesOf, faviconHref, svgBadgeUrl } from "./channels.ts";

/** 浏览器副作用：CSS 变量上 :root + favicon 替换 + 可选标题 */
export function applyTokensToDocument(tokens: ThemeTokens, documentTitle?: string): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  for (const [key, value] of Object.entries(cssVariablesOf(tokens))) {
    root.style.setProperty(key, value);
  }
  let link = document.querySelector<HTMLLinkElement>("link[rel='icon']");
  if (!link) {
    link = document.createElement("link");
    link.rel = "icon";
    document.head.appendChild(link);
  }
  link.href = faviconHref(tokens);
  if (documentTitle) document.title = documentTitle;
}

/**
 * App.tsx 挂载一次：订阅 store，token 变化即重下发双通道 + 同步标题。
 *
 * 标题规则（theming.md §5.2）：theme 品牌名（显式设置时）→ `${应用名} · 产品品牌`。
 * 产品品牌走 brand.ts 既有解析（运行时注入 → 构建期 → Modu），不再写死 "Oct Modu"。
 */
export function useThemeEffects(appTitle: string): void {
  const { tokens } = useTheme();
  useEffect(() => {
    const title = tokens.brand.name ?? `${appTitle} · ${productBrand()}`;
    applyTokensToDocument(tokens, title);
  }, [tokens, appTitle]);
}
