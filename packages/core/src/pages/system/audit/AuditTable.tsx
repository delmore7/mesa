/**
 * 审计表：只渲染。
 *
 * 列的选择围绕「谁 / 何时 / 动了什么 / 为什么被拒」：`status` 只对命令审计有意义
 * （配置写与授权变更没有"失败记录"——失败的那些根本没写进审计），所以空值显示为 —。
 */
import type { ReactElement } from "react";
import { Space, Table, Tag, Tooltip, Typography } from "antd";

import {
  SYSTEM_AUDIT_SOURCE_LABEL,
  type SystemAuditSource,
  type SystemAuditView,
} from "../../../system/types.ts";

const SOURCE_COLOR: Record<SystemAuditSource, string> = {
  skeleton: "blue",
  command: "geekblue",
  config: "magenta",
};

const STATUS_COLOR: Record<string, string> = {
  ok: "green",
  rejected: "orange",
  failed: "red",
  replay: "purple",
  dryrun: "default",
};

export function AuditTable({
  entries,
  loading,
  onOpen,
}: {
  entries: SystemAuditView[];
  loading: boolean;
  onOpen?: (entry: SystemAuditView) => void;
}): ReactElement {
  return (
    <Table<SystemAuditView>
      size="small"
      rowKey="id"
      dataSource={entries}
      loading={loading}
      pagination={entries.length > 30 ? { pageSize: 30, showSizeChanger: false } : false}
      scroll={{ x: 900 }}
      onRow={(record) => ({
        onClick: () => onOpen?.(record),
        style: { cursor: onOpen ? "pointer" : undefined },
      })}
      columns={[
        {
          title: "时间",
          dataIndex: "createdAt",
          width: 170,
          render: (value: string) => new Date(value).toLocaleString("zh-CN", { hour12: false }),
        },
        {
          title: "来源",
          dataIndex: "source",
          width: 100,
          render: (value: SystemAuditSource) => (
            <Tag color={SOURCE_COLOR[value] ?? "default"}>{SYSTEM_AUDIT_SOURCE_LABEL[value] ?? value}</Tag>
          ),
        },
        { title: "操作者", dataIndex: "actor", width: 130 },
        {
          title: "动作",
          dataIndex: "action",
          width: 170,
          render: (value: string) => <Typography.Text code>{value}</Typography.Text>,
        },
        {
          title: "对象",
          key: "entity",
          width: 190,
          render: (_value: unknown, record: SystemAuditView) =>
            record.entityId ? `${record.entity} · ${record.entityId}` : record.entity,
        },
        {
          title: "结果",
          dataIndex: "status",
          width: 90,
          render: (value: string | undefined) =>
            value ? <Tag color={STATUS_COLOR[value] ?? "default"}>{value}</Tag> : <Typography.Text type="secondary">—</Typography.Text>,
        },
        {
          title: "明细",
          dataIndex: "detail",
          ellipsis: true,
          render: (value: Record<string, unknown> | undefined) => {
            if (!value) return <Typography.Text type="secondary">—</Typography.Text>;
            const text = JSON.stringify(value);
            return (
              <Tooltip title={text.length > 400 ? `${text.slice(0, 400)}…` : text}>
                <Space size={4}>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {text.length > 80 ? `${text.slice(0, 80)}…` : text}
                  </Typography.Text>
                </Space>
              </Tooltip>
            );
          },
        },
      ]}
    />
  );
}
