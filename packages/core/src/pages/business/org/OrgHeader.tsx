/**
 * 组织页头部：标题 + 刷新 / 嵌入 / 表格视图。
 *
 * 曾经这里还有一枚「表结构」按钮，跳 `#/explorer?t=<resource>`。结构浏览器是配置台的页面，
 * 2026-11-01 随 studio 一起删除后，这个按钮落到「该功能属于配置台」的提示页 ——
 * 而配置台已经不存在了，等于点进一条死链（比 404 更糟：它让人去找一个不再存在的端）。
 * 表结构属于编排面，现在的看法是 `npm run modu -- check --project <项目目录>` 与 `.modu/models.json`。
 */
import type { ReactElement } from "react";
import { Button, Space, Tag, Typography } from "antd";
import { LinkOutlined, ReloadOutlined } from "@ant-design/icons";

import { applyHref } from "../../../router/hashRouter.tsx";
import { ORG_RESOURCE } from "./model.ts";

export function OrgHeader({
  refreshing,
  onRefresh,
  onEmbed,
}: {
  refreshing: boolean;
  onRefresh: () => void;
  onEmbed: () => void;
}): ReactElement {
  return (
    <Space wrap align="center" style={{ justifyContent: "space-between", width: "100%" }}>
      <Space wrap align="center">
        <Typography.Title level={3} style={{ margin: 0 }}>
          组织架构管理
        </Typography.Title>
        <Typography.Text code>{ORG_RESOURCE}</Typography.Text>
        <Tag color="orange">只读</Tag>
        <Tag color="blue">@refinedev/supabase</Tag>
      </Space>
      <Space>
        <Button icon={<ReloadOutlined />} loading={refreshing} onClick={onRefresh}>
          刷新
        </Button>
        <Button icon={<LinkOutlined />} onClick={onEmbed}>
          嵌入
        </Button>
        <Button onClick={() => applyHref(`#/${ORG_RESOURCE}`)}>表格视图</Button>
      </Space>
    </Space>
  );
}
