/**
 * 表单页头部：返回列表 + 标题 + 资源 id + 可写模式警告。
 */
import type { ReactElement } from "react";
import { Alert, Button, Space, Typography } from "antd";
import { ArrowLeftOutlined } from "@ant-design/icons";

import { applyHref } from "../../../router/hashRouter.tsx";

export function FormHeader({
  basePath,
  resource,
  title,
}: {
  basePath: string;
  resource: string;
  title: string;
}): ReactElement {
  return (
    <>
      <Space wrap align="center">
        <Button icon={<ArrowLeftOutlined />} onClick={() => applyHref(`#${basePath}`)}>
          返回列表
        </Button>
        <Typography.Title level={4} style={{ margin: 0 }}>
          {title}
        </Typography.Title>
        <Typography.Text code>{resource}</Typography.Text>
      </Space>

      <Alert
        type="warning"
        showIcon
        message="可写模式已开启（VITE_PG_ALLOW_WRITE=true）"
        description="提交将真实写入远端数据库。请确认这是预期行为。"
      />
    </>
  );
}
