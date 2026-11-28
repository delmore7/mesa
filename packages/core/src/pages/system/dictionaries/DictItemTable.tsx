/**
 * 字典项表格（右栏）：只渲染。
 */
import type { ReactElement } from "react";
import { Button, Popconfirm, Space, Table, Tag, Typography } from "antd";

import { SYSTEM_STATUS_LABEL, type SystemDictItem } from "../../../system/types.ts";

/** 常见颜色 → antd Tag 色名（字典项里存的是语义色，渲染时兜底为默认色） */
const TAG_COLORS = new Set([
  "red",
  "green",
  "blue",
  "orange",
  "purple",
  "cyan",
  "magenta",
  "gold",
  "lime",
  "volcano",
  "geekblue",
  "default",
]);

export function DictItemTable({
  items,
  canWrite,
  onEdit,
  onDelete,
}: {
  items: SystemDictItem[];
  canWrite: boolean;
  onEdit: (item: SystemDictItem) => void;
  onDelete: (item: SystemDictItem) => void;
}): ReactElement {
  return (
    <Table<SystemDictItem>
      size="small"
      rowKey="id"
      dataSource={[...items].sort((a, b) => a.sort - b.sort || a.value.localeCompare(b.value))}
      pagination={false}
      columns={[
        {
          title: "值",
          dataIndex: "value",
          width: 140,
          render: (value: string) => <Typography.Text code>{value}</Typography.Text>,
        },
        {
          title: "标签",
          dataIndex: "label",
          render: (value: string, record) => (
            <Tag color={record.color && TAG_COLORS.has(record.color) ? record.color : undefined}>
              {value}
            </Tag>
          ),
        },
        {
          title: "颜色",
          dataIndex: "color",
          width: 100,
          render: (value: string | undefined) =>
            value ? <Typography.Text type="secondary">{value}</Typography.Text> : "—",
        },
        { title: "排序", dataIndex: "sort", width: 70 },
        {
          title: "状态",
          dataIndex: "status",
          width: 90,
          render: (value: SystemDictItem["status"]) => (
            <Tag color={value === "active" ? "green" : "red"}>{SYSTEM_STATUS_LABEL[value]}</Tag>
          ),
        },
        {
          title: "操作",
          key: "actions",
          width: 120,
          render: (_value: unknown, record) => (
            <Space size={4}>
              <Button size="small" type="link" disabled={!canWrite} onClick={() => onEdit(record)}>
                编辑
              </Button>
              <Popconfirm
                title={`删除项 ${record.value}？`}
                okText="删除"
                okButtonProps={{ danger: true }}
                cancelText="取消"
                disabled={!canWrite}
                onConfirm={() => onDelete(record)}
              >
                <Button size="small" type="link" danger disabled={!canWrite}>
                  删除
                </Button>
              </Popconfirm>
            </Space>
          ),
        },
      ]}
    />
  );
}
