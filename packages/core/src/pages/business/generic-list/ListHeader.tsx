/**
 * 列表页头部：标题 / 资源 id / 表或视图 / 只读态 / 总数 / 操作按钮。
 */
import type { ReactElement } from "react";
import { Button, Space, Tag, Typography } from "antd";
import { PlusOutlined, ReloadOutlined } from "@ant-design/icons";

import { applyHref } from "../../../router/hashRouter.tsx";
import type { TableMeta } from "../../../postgrest/types.ts";

export function ListHeader({
  table,
  resource,
  label,
  basePath,
  readOnly,
  canCreate,
  total,
  refreshing,
  onRefresh,
}: {
  table: TableMeta;
  resource: string;
  label: string;
  basePath: string;
  readOnly: boolean;
  canCreate: boolean;
  total: number;
  refreshing: boolean;
  onRefresh: () => void;
}): ReactElement {
  return (
    <Space wrap align="center" style={{ justifyContent: "space-between", width: "100%" }}>
      <Space wrap align="center">
        <Typography.Title level={4} style={{ margin: 0 }}>
          {label}
        </Typography.Title>
        <Typography.Text code>{resource}</Typography.Text>
        {table.kind === "view" ? <Tag color="purple">视图</Tag> : <Tag color="blue">表</Tag>}
        {readOnly ? <Tag color="orange">只读</Tag> : <Tag color="red">可写</Tag>}
        <Tag>共 {total} 条</Tag>
      </Space>
      <Space>
        <Button icon={<ReloadOutlined />} onClick={onRefresh} loading={refreshing}>
          刷新
        </Button>
        {!readOnly && canCreate ? (
          <Button
            type="primary"
            icon={<PlusOutlined />}
            onClick={() => applyHref(`#${basePath}/create`)}
          >
            新建
          </Button>
        ) : null}
      </Space>
    </Space>
  );
}
