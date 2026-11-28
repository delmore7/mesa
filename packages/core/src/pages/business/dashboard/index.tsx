/**
 * 首页（workbench，两端共用）：只做编排。
 *
 * 一功能一目录（docs/requirements/page-layout.md）：
 *   ReadOnlyBanner        只读 / 可写状态横幅
 *   CatalogStatusAlerts   元数据加载失败 / 部分失败提示
 *   StatsRow              四个统计卡
 *   ConnectionCard        连接信息（PostgREST 地址、schema、写入开关…）
 *   SchemaOverview        各 schema 概览（表/视图清单）
 */
import { useState, type ReactElement } from "react";
import { Button, Space, Typography } from "antd";
import { InfoCircleOutlined } from "@ant-design/icons";

import { PlatformInfoModal } from "./PlatformInfoModal.tsx";
import { StatsRow } from "./StatsRow.tsx";

/**
 * 首页只做编排：标题 + 统计卡；平台实施期的技术说明（只读横幅 / 连接信息 / schema 概览）
 * 收进「平台与连接状态」弹窗——常驻会让业务用户误以为是「登录提示没消掉」（2026-11-17 走查）。
 */
export function Dashboard(): ReactElement {
  const [infoOpen, setInfoOpen] = useState(false);
  return (
    <Space direction="vertical" size={16} style={{ width: "100%" }}>
      <Space wrap align="center" style={{ justifyContent: "space-between", width: "100%" }}>
        <Typography.Title level={3} style={{ margin: 0 }}>
          Oct Modu · 低码管理平台
        </Typography.Title>
        <Button icon={<InfoCircleOutlined />} onClick={() => setInfoOpen(true)}>
          平台与连接状态
        </Button>
      </Space>

      <StatsRow />

      <PlatformInfoModal open={infoOpen} onClose={() => setInfoOpen(false)} />
    </Space>
  );
}
