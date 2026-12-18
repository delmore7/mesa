/**
 * 外壳 · 顶栏（ant-design-pro 的 PageHeader / GlobalHeader 形态）。
 *
 * 设计取舍（用户明确要求「顶栏清空，只留面包屑 + 右上用户」）：
 *  - 左侧：面包屑（当前所在位置）。这是 ProLayout 顶栏唯一的导航信息。
 *  - 右侧：用户菜单。请求日志、退出登录、配置台入口都收进这个下拉，
 *    不再用一排标签把顶栏塞满（旧版塞了 schema 数 / 端 / 只读 / 数据源地址四块）。
 *  - **studio 额外保留一行「元数据加载状态」**：它是配置台的操作前提
 *    （元数据没加载完就没法配数据源/页面），且 `verify:browser` 依赖它可见。
 *    workbench 是业务端，不显示这类运维信息 —— 你要的「清空」在业务台严格成立。
 */
import type { ReactElement } from "react";
import { Avatar, Badge, Breadcrumb, Button, Dropdown, Layout, Space, Tag, Tooltip, Typography } from "antd";
import {
  AppstoreOutlined,
  BellOutlined,
  DownOutlined,
  HistoryOutlined,
  IdcardOutlined,
  LogoutOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  QuestionCircleOutlined,
  UserOutlined,
} from "@ant-design/icons";

import type { AppManifest } from "../../apps/types.ts";
import { canSwitchApp, listApps, switchApp } from "../../apps/store.ts";
import { appConfig } from "../../config.ts";
import { BUILD_SURFACE, currentSurface, SURFACE_LABEL } from "../../surface/index.ts";

import { useTheme } from "../../theme/store.ts";
import type { BreadcrumbEntry } from "./breadcrumb.ts";
import { ThemeSwitcher } from "./ThemeSwitcher.tsx";

export interface ShellHeaderProps {
  app: AppManifest;
  crumbs: BreadcrumbEntry[];
  /** 当前登录者（平台 IAM） */
  currentUser?: { nickname: string; username: string };
  /** 已加载 schema 数（仅 studio 显示） */
  schemaCount?: number;
  catalogLoading?: boolean;
  requestCount: number;
  /** 出现过非 GET 请求（只读被绕过时用红色示警） */
  writeAttempts: number;
  onOpenLog: () => void;
  onLogout: () => void;
  /** 项目皮肤：折叠按钮移到顶栏时由 AppLayout 传入 */
  onToggle?: () => void;
  collapsed?: boolean;
}

export function ShellHeader({
  app,
  crumbs,
  currentUser,
  schemaCount,
  catalogLoading,
  requestCount,
  writeAttempts,
  onOpenLog,
  onLogout,
  onToggle,
  collapsed,
}: ShellHeaderProps): ReactElement {
  const { tokens, spec } = useTheme();
  const chrome = spec.chrome;
  /** 项目皮肤：只在显式声明 hideDebugTools 时替换右上角，缺省行为逐像素不变 */
  const skin = chrome?.hideDebugTools === true;
  const headerHeight = tokens.layout.headerHeight;
  return (
    <Layout.Header
      style={{
        background: "var(--modu-bg-header)",
        borderBlockEnd: "1px solid var(--modu-border)",
        height: headerHeight,
        lineHeight: `${headerHeight}px`,
        paddingInline: 20,
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        position: "sticky",
        top: 0,
        zIndex: 10,
        overflow: "hidden",
      }}
    >
      <Space size={12} style={{ flex: "1 1 auto", minWidth: 0, overflow: "hidden" }}>
        {chrome?.collapseInHeader && onToggle ? (
          <Button
            type="text"
            size="small"
            aria-label={collapsed ? "展开菜单" : "收起菜单"}
            icon={collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
            onClick={onToggle}
          />
        ) : null}
        <Breadcrumb
          items={crumbs.map((entry) => ({
            title: entry.href ? (
              <a href={entry.href} style={{ whiteSpace: "nowrap" }}>{entry.title}</a>
            ) : (
              <Typography.Text strong style={{ whiteSpace: "nowrap" }}>
                {entry.title}
              </Typography.Text>
            ),
          }))}
        />
        {/* 仅配置台显示：元数据是否就绪是配置操作的前提 */}
        {BUILD_SURFACE === "studio" ? (
          <Space size={6}>
            <Tag color={currentSurface() === "studio" ? "geekblue" : "cyan"} style={{ marginInlineEnd: 0 }}>
              {SURFACE_LABEL[currentSurface()]}
            </Tag>
            <Typography.Text type={catalogLoading ? "warning" : "secondary"} style={{ fontSize: 12 }}>
              {catalogLoading ? "元数据加载中…" : `已加载 ${schemaCount ?? 0} 个 schema`}
            </Typography.Text>
            <Tooltip title={`数据源：${appConfig.pgUrl}（${appConfig.readOnly ? "只读" : "可写"}）`}>
              <Tag color={appConfig.readOnly ? "green" : "red"} style={{ marginInlineEnd: 0 }}>
                {appConfig.readOnly ? "只读" : "可写"}
              </Tag>
            </Tooltip>
          </Space>
        ) : null}
      </Space>

      {skin ? (
        <Space size={12} style={{ flexShrink: 0 }}>
          <ThemeSwitcher />
          {chrome?.envTag ? (
            <Tag color="warning" style={{ marginInlineEnd: 0 }}>{chrome.envTag}</Tag>
          ) : null}
          <Tooltip title="帮助">
            <Button type="text" size="small" icon={<QuestionCircleOutlined />} />
          </Tooltip>
          <Badge count={chrome?.noticeCount ?? 0} size="small" overflowCount={99}>
            <Button type="text" size="small" icon={<BellOutlined />} />
          </Badge>
          {chrome?.userName || chrome?.avatarText ? (
            <Space size={8} style={{ alignItems: "center" }}>
              <Avatar size={28} style={{ backgroundColor: tokens.colors.primary, flexShrink: 0 }}>
                {chrome?.avatarText ?? "U"}
              </Avatar>
              {/*
                不能用 `Space direction="vertical"`：它的每个 .ant-space-item 会继承 header
                的 `lineHeight: headerHeight`（56px），两行文字各撑成 56px、合计 112px，
                垂直居中后溢出顶栏、看起来像「张三 / 角色」跑到了头像上方。
                改用普通 div + flex column，并显式 lineHeight: normal 切断继承。
              */}
              <div style={{ display: "flex", flexDirection: "column", lineHeight: "normal" }}>
                <Typography.Text
                  strong
                  style={{ fontSize: 13, lineHeight: "18px", whiteSpace: "nowrap" }}
                >
                  {chrome?.userName ?? ""}
                </Typography.Text>
                {chrome?.userRole ? (
                  <Typography.Text
                    type="secondary"
                    style={{ fontSize: 11, lineHeight: "16px", whiteSpace: "nowrap" }}
                  >
                    {chrome.userRole}
                  </Typography.Text>
                ) : null}
              </div>
            </Space>
          ) : null}
        </Space>
      ) : (
      <Space size={8} style={{ flexShrink: 0 }}>
        <ThemeSwitcher />
        {/*
          应用切换：**只属于 studio**。
          studio 是配置台，一个部署要管多个项目（同源 `?app=` 承载），实施者需要在这里切。
          workbench 是业务台：**一个部署 = 一个项目**，业务用户没有"切到另一个系统"的场景，
          这个下拉对他们只是噪声（也让"我在用哪个系统"变得含糊）。因此按端静态拆分 ——
          workbench 构建时整段被消除，产物里连这段文案都不留。
          `canSwitchApp()` 仍然保留：独立部署（VITE_APP_ID 固定）时 studio 也不显示。
        */}
        {BUILD_SURFACE === "studio" && canSwitchApp() ? (
          <Dropdown
            menu={{
              items: listApps().map((item) => ({
                key: item.id,
                label: (
                  <Space size={6}>
                    <span>{item.logo ?? "▦"}</span>
                    <span>{item.title}</span>
                    {item.id === app.id ? <Tag color="blue">当前</Tag> : null}
                  </Space>
                ),
              })),
              onClick: ({ key }) => switchApp(key),
            }}
          >
            <Button size="small" type="text" icon={<AppstoreOutlined />}>
              {app.title} <DownOutlined style={{ fontSize: 10 }} />
            </Button>
          </Dropdown>
        ) : null}

        {currentUser ? (
          <Dropdown
            trigger={["click"]}
            menu={{
              items: [
                {
                  key: "who",
                  label: (
                    <Space direction="vertical" size={0}>
                      <Typography.Text strong>{currentUser.nickname}</Typography.Text>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {currentUser.username}
                      </Typography.Text>
                    </Space>
                  ),
                  disabled: true,
                },
                { type: "divider" },
                // 「我的」（双端共享只读页）：我的角色 / 我的组织 / 我的权限码。
                // 交互基准：Directus 用户自视角（docs/requirements/ui-borrowing.md §5-5）。
                {
                  key: "account",
                  icon: <IdcardOutlined />,
                  label: "我的角色 / 组织",
                },
                // 请求日志收进下拉：它是个诊断工具，不该占顶栏主位
                {
                  key: "log",
                  icon: <HistoryOutlined />,
                  label: (
                    <Space size={6}>
                      请求日志
                      <Badge count={requestCount} size="small" overflowCount={999} />
                      {writeAttempts > 0 ? <Tag color="red">有非 GET</Tag> : null}
                    </Space>
                  ),
                },
                { type: "divider" as const },
                { key: "logout", icon: <LogoutOutlined />, label: "退出登录", danger: true },
              ],
              onClick: ({ key }) => {
                if (key === "logout") onLogout();
                else if (key === "log") onOpenLog();
                else if (key === "account") window.location.hash = "#/account";
              },
            }}
          >
            <Button size="small" type="text" icon={<UserOutlined />}>
              {currentUser.nickname}
            </Button>
          </Dropdown>
        ) : (
          <Tooltip title="查看实际发出的 PostgREST 请求">
            <Badge count={requestCount} size="small" overflowCount={999}>
              <Button
                size="small"
                type="text"
                icon={<HistoryOutlined />}
                danger={writeAttempts > 0}
                onClick={onOpenLog}
              />
            </Badge>
          </Tooltip>
        )}
      </Space>
      )}
    </Layout.Header>
  );
}
