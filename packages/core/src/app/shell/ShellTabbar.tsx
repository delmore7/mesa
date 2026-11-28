/**
 * 外壳 · 移动端底部 Tab（H5 外壳，2026-11-14）。
 *
 * 与侧栏（ShellSider）的分工：底部 Tab 只渲染 `surface=mobile` 的菜单叶子
 * （`collectMobileTabs` 收集，AppLayout 在窄视口且非空时启用）——
 * PC 侧栏与移动 Tab 是同一份 menus.json 的两个面，互不混排。
 *
 * 为什么不用 antd 组件：桌面 antd 没有移动 TabBar（antd-mobile 才有），
 * 而这里要的东西极小——一排图标+文字的可点项。自绘一个 flex 条最省，
 * 主题色走 antd token，底色沿用主题 CSS 变量（与侧栏/头部同源）。
 */
import type { ReactElement } from "react";
import { theme as antdTheme } from "antd";

import { iconOfOrFallback } from "./icons.tsx";
import type { MobileTabItem } from "./menu.ts";

/** 条体高度（不含 iPhone 底部安全区；安全区用 env() 追加在 padding 上） */
export const TABBAR_HEIGHT = 52;

export function ShellTabbar({
  items,
  activeKey,
  onSelect,
}: {
  items: MobileTabItem[];
  activeKey: string;
  onSelect: (key: string) => void;
}): ReactElement {
  const { token } = antdTheme.useToken();
  return (
    <nav
      aria-label="移动端导航"
      style={{
        position: "fixed",
        insetInline: 0,
        bottom: 0,
        zIndex: 100,
        display: "flex",
        alignItems: "stretch",
        height: TABBAR_HEIGHT,
        paddingBottom: "env(safe-area-inset-bottom)",
        background: "var(--modu-bg-container)",
        borderTop: "1px solid var(--modu-border)",
        overflowX: "auto",
        overflowY: "hidden",
      }}
    >
      {items.map((item) => {
        const active = item.key === activeKey;
        return (
          <button
            key={item.key}
            type="button"
            onClick={() => onSelect(item.key)}
            style={{
              flex: "1 0 72px",
              minWidth: 72,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: 2,
              border: "none",
              background: "transparent",
              cursor: "pointer",
              padding: "6px 4px",
              color: active ? token.colorPrimary : token.colorTextSecondary,
              fontWeight: active ? 600 : 400,
              fontSize: active ? 20 : 18,
            }}
          >
            {iconOfOrFallback(item.icon)}
            <span style={{ fontSize: 11, lineHeight: "14px" }}>{item.label}</span>
          </button>
        );
      })}
    </nav>
  );
}
