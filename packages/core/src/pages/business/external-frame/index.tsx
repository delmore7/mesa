/**
 * 外链菜单节点容器：把自定义路由里的外链地址用 iframe 呈现，避免离开平台。
 */
import type { ReactElement } from "react";
import { Card, Space, Typography } from "antd";
import { LinkOutlined } from "@ant-design/icons";

export function ExternalFrame({ url, title }: { url: string; title?: string }): ReactElement {
  return (
    <Space direction="vertical" size={12} style={{ width: "100%" }}>
      <Space wrap align="center">
        <LinkOutlined />
        <Typography.Title level={4} style={{ margin: 0 }}>
          {title ?? "外部页面"}
        </Typography.Title>
        <Typography.Text code copyable>
          {url}
        </Typography.Text>
      </Space>
      <Card styles={{ body: { padding: 0 } }}>
        <iframe
          src={url}
          title={title ?? "外部页面"}
          style={{ width: "100%", height: "calc(100vh - 200px)", border: 0 }}
        />
      </Card>
    </Space>
  );
}