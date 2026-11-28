/**
 * 详情页头部：返回 / 标题 / 主键标签 / 只读标签 / 刷新 / 编辑。
 */
import type { ReactElement } from "react";
import { Button, Space, Tag, Typography } from "antd";
import { ArrowLeftOutlined, EditOutlined, ReloadOutlined } from "@ant-design/icons";

import { applyHref } from "../../../router/hashRouter.tsx";
import type { TableMeta } from "../../../postgrest/types.ts";

export function ShowHeader({
  table,
  resource,
  id,
  label,
  basePath,
  readOnly,
  canUpdate,
  refreshing,
  onRefresh,
}: {
  table: TableMeta;
  resource: string;
  id: string;
  label: string;
  basePath: string;
  readOnly: boolean;
  canUpdate: boolean;
  refreshing: boolean;
  onRefresh: () => void;
}): ReactElement {
  return (
    <Space wrap align="center" style={{ justifyContent: "space-between", width: "100%" }}>
      <Space wrap align="center">
        <Button icon={<ArrowLeftOutlined />} onClick={() => applyHref(`#${basePath}`)}>
          返回列表
        </Button>
        <Typography.Title level={4} style={{ margin: 0 }}>
          {label} · 详情
        </Typography.Title>
        <Typography.Text code>{resource}</Typography.Text>
        <Tag color="default">
          {table.primaryKey.join("+")} = {id}
        </Tag>
        {readOnly ? <Tag color="orange">只读</Tag> : null}
      </Space>
      <Space>
        <Button icon={<ReloadOutlined />} onClick={onRefresh} loading={refreshing}>
          刷新
        </Button>
        {!readOnly && canUpdate ? (
          <Button
            type="primary"
            icon={<EditOutlined />}
            onClick={() => applyHref(`#${basePath}/edit/${encodeURIComponent(id)}`)}
          >
            编辑
          </Button>
        ) : null}
      </Space>
    </Space>
  );
}
