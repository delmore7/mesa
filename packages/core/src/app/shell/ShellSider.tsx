/**
 * 外壳 · 侧栏（ant-design-pro 的 ProLayout/Sider 形态）。
 *
 * 与旧实现的差别（这是本次重构的核心）：
 *  1. **Logo 区与菜单区一体**，高度固定 56px、与顶栏同高对齐（旧版 padding 16 撑成 76px，
 *     顶栏与侧栏的基线是歪的）。
 *  2. **菜单可滚动**，侧栏底部固定一个「折叠」按钮（旧版靠 antd Sider 自带的窄条 triggers，
 *     折叠后只留一个细条，视觉上像断掉的）。
 *  3. 折叠态只显示图标，**hover 出 tooltip**（ProLayout 的默认行为）。
 *  4. 折叠态下用 `inlineCollapsed` 而不是重算宽度，避免菜单文字抖动。
 */
import type { ReactElement } from "react";
import { Layout, Menu, Tooltip, Typography, theme as antdTheme } from "antd";
import type { MenuProps } from "antd";
import { MenuFoldOutlined, MenuUnfoldOutlined } from "@ant-design/icons";

import type { AppManifest } from "../../apps/types.ts";
import { useTheme } from "../../theme/store.ts";
import { relativeLuminance } from "../../theme/spec.ts";
import { ModuLogo } from "../../theme/Logo.tsx";
import { currentBrand } from "./brand.ts";
import { getConfigSource } from "../../config/configSource.ts";
import type { MenuItems, MenuNodeItem } from "./menu.ts";
import { iconOfOrFallback } from "./icons.tsx";

export const SIDER_WIDTH = 224;
export const SIDER_COLLAPSED_WIDTH = 64;
/** 侧栏 logo 区 / 顶栏 的统一高度（ProLayout 默认 56） */
export const HEADER_HEIGHT = 56;

/**
 * 纯数据菜单 → antd items（**图标名在这里才变成组件**）。
 *
 * 分工：`menu.ts` 只算「有哪些节点、图标叫什么」，本文件负责渲染。
 * 这样菜单逻辑能在 Node 里单测，而 JSX 不渗进纯逻辑。
 */
function toAntdItems(items: MenuItems): NonNullable<MenuProps["items"]> {
  return items.map((item: MenuNodeItem) => ({
    key: item.key,
    // 一级项必须有图标：折叠态下无图标的项会被 antd 渲染成标题首字（「总」「系」）
    icon: iconOfOrFallback(item.icon),
    label: item.label,
    type: item.type,
    disabled: item.disabled,
    children: item.children ? (toAntdItems(item.children) as never) : undefined,
  })) as NonNullable<MenuProps["items"]>;
}

export function ShellSider({
  app,
  collapsed,
  onToggle,
  items,
  selectedKeys,
  openKeys,
  onOpenChange,
  onSelect,
}: {
  app: AppManifest;
  collapsed: boolean;
  onToggle: () => void;
  items: MenuItems;
  selectedKeys: string[];
  openKeys?: string[];
  onOpenChange?: (keys: string[]) => void;
  onSelect: MenuProps["onClick"];
}): ReactElement {
  // 项目模式（配置来自项目）才显示项目名；studio 是配置台，显示产品名
  const projectMode = (() => {
    try {
      const kind = getConfigSource().kind;
      return kind === "workspace" || kind === "hub";
    } catch {
      return false;
    }
  })();
  const { tokens, spec } = useTheme();
  const chrome = spec.chrome;
  const siderWidth = tokens.layout.siderWidth;
  const headerHeight = tokens.layout.headerHeight;
  /*
   * 深色侧栏（原型 Ant Design Pro 的深蓝侧栏）：antd Menu 的 theme 必须跟着亮度切，
   * 否则 siderBg 变深了、菜单文字仍是深色。缺省白底 → 与老版本逐像素一致。
   */
  const { token: antdToken } = antdTheme.useToken();
  const siderDark = relativeLuminance(tokens.surfaces.siderBg) < 0.2;
  // 品牌名取值链：theme 显式品牌名 → （既有三级解析：运行时注入 → 构建期 → 项目名 → Modu）
  const brandName = tokens.brand.name ?? currentBrand(projectMode ? app.title : undefined);

  return (
    <Layout.Sider
      theme={siderDark ? "dark" : "light"}
      width={siderWidth}
      collapsedWidth={SIDER_COLLAPSED_WIDTH}
      collapsed={collapsed}
      // 手写折叠按钮（见底部），关掉 antd 自带的窄条把手
      trigger={null}
      style={{
        background: "var(--modu-bg-sider)",
        borderInlineEnd: siderDark ? "1px solid rgba(255,255,255,.06)" : "1px solid var(--modu-border)",
        height: "100vh",
        position: "sticky",
        top: 0,
      }}
    >
      {/* antd 会把 children 包进 `.ant-layout-sider-children`（不是 flex 容器），
          所以这里自建一层满高 flex：否则底部的折叠按钮会紧贴菜单、浮在页面中间。 */}
      <div style={{ height: "100%", display: "flex", flexDirection: "column" }}>
      {/* Logo 区：与顶栏同高，保证两条水平线对齐 */}
      <div
        style={{
          height: headerHeight,
          display: "flex",
          alignItems: "center",
          gap: 10,
          paddingInline: collapsed ? 0 : 16,
          justifyContent: collapsed ? "center" : "flex-start",
          borderBlockEnd: siderDark ? "1px solid rgba(255,255,255,.06)" : "1px solid var(--modu-border)",
          flexShrink: 0,
          overflow: "hidden",
        }}
      >
        {/* 平台 logo 位（theming.md D5）：logoUrl → logo 文本 → VITE_LOGO → 主色图标 */}
        <ModuLogo tokens={tokens} size={20} />
        {!collapsed ? (
          /*
            项目模式下显示**项目名**（一个项目=一套独立业务系统），否则显示产品名。
            见 shell/brand.ts 的取值优先级说明。
            侧栏仅 223px：长名会省略号截断，所以 title 给全名（hover 可见）。
          */
          <Typography.Text
            strong
            ellipsis
            title={brandName}
            style={{
              fontSize: 15,
              letterSpacing: 0.2,
              // 深色底上的品牌名用 antd 的「浅底实色」token，不写死颜色值（verify:shell 守 token 化）
              color: siderDark ? antdToken.colorTextLightSolid : undefined,
            }}
          >
            {brandName}
          </Typography.Text>
        ) : null}
      </div>

      {/* 菜单区：独立滚动，长菜单不会把折叠按钮顶出视口 */}
      <div style={{ flex: 1, overflowY: "auto", overflowX: "hidden", paddingBlock: 8 }}>
        <Menu
          mode="inline"
          theme={siderDark ? "dark" : "light"}
          // 必须显式告诉 Menu「已折叠」：Sider 只改宽度，Menu 不知道就会把文字挤成
          // 「总」（实测折叠后「总览」显示成「总」）。inlineCollapsed 会让它只渲染图标。
          inlineCollapsed={collapsed}
          inlineIndent={16}
          items={toAntdItems(items)}
          selectedKeys={selectedKeys}
          openKeys={collapsed ? undefined : openKeys}
          onOpenChange={onOpenChange}
          onClick={onSelect}
          style={{ borderInlineEnd: "none" }}
        />
      </div>

      {/* 项目皮肤：侧栏底部版本说明（原型的两行小字） */}
      {chrome?.siderFooter && !collapsed ? (
        <div
          style={{
            borderBlockStart: siderDark ? "1px solid rgba(255,255,255,.06)" : "1px solid var(--modu-border)",
            padding: "12px 16px",
            flexShrink: 0,
            color: siderDark ? "rgba(255,255,255,.3)" : "var(--modu-text-tertiary)",
            fontSize: 11,
            lineHeight: 1.7,
            whiteSpace: "pre-line",
          }}
        >
          {chrome.siderFooter}
        </div>
      ) : null}

      {/* 折叠按钮：固定在侧栏底部（ProLayout 的 sider-menu-footer 位置）；皮肤模式挪到顶栏 */}
      {!chrome?.collapseInHeader ? (
        <div
          style={{
            borderBlockStart: "1px solid var(--modu-border)",
            height: 44,
            display: "flex",
            alignItems: "center",
            justifyContent: collapsed ? "center" : "flex-end",
            paddingInline: collapsed ? 0 : 12,
            flexShrink: 0,
          }}
        >
          <Tooltip title={collapsed ? "展开菜单" : "收起菜单"} placement="right">
            <span
              role="button"
              aria-label={collapsed ? "展开菜单" : "收起菜单"}
              onClick={onToggle}
              style={{
                cursor: "pointer",
                color: siderDark ? "rgba(255,255,255,.45)" : "var(--modu-text-tertiary)",
                fontSize: 16,
                lineHeight: 1,
                padding: 6,
                borderRadius: 6,
                display: "inline-flex",
              }}
            >
              {collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
            </span>
          </Tooltip>
        </div>
      ) : null}
      </div>
    </Layout.Sider>
  );
}
