/**
 * 骨架导航表格：两层（分组 + 页面），只渲染。
 */
import type { ReactElement } from "react";
import { Button, Space, Table, Tag, Typography } from "antd";

export interface SystemMenuView {
  id: string;
  parentId: string | null;
  code: string;
  title: string;
  kind: "group" | "page" | "link";
  path?: string;
  icon?: string;
  permissionCode?: string;
  sort: number;
  visible: boolean;
  depth: number;
}

const KIND_LABEL: Record<SystemMenuView["kind"], { text: string; color: string }> = {
  group: { text: "分组", color: "default" },
  page: { text: "页面", color: "blue" },
  link: { text: "链接", color: "purple" },
};

export function MenuTable({
  rows,
  canWrite,
  onEdit,
}: {
  rows: SystemMenuView[];
  canWrite: boolean;
  onEdit: (row: SystemMenuView) => void;
}): ReactElement {
  return (
    <Table<SystemMenuView>
      size="small"
      rowKey="id"
      dataSource={rows}
      pagination={false}
      scroll={{ x: 900 }}
      columns={[
        {
          title: "名称",
          dataIndex: "title",
          width: 260,
          render: (value: string, record) => (
            <span style={{ paddingInlineStart: record.depth * 20 }}>
              {record.depth > 0 ? (
                <Typography.Text type="secondary" style={{ marginInlineEnd: 6 }}>
                  └
                </Typography.Text>
              ) : null}
              <Typography.Text strong={record.depth === 0}>{value}</Typography.Text>
            </span>
          ),
        },
        {
          title: "类型",
          dataIndex: "kind",
          width: 90,
          render: (value: SystemMenuView["kind"]) => (
            <Tag color={KIND_LABEL[value].color}>{KIND_LABEL[value].text}</Tag>
          ),
        },
        {
          title: "编码",
          dataIndex: "code",
          width: 120,
          render: (value: string) => <Typography.Text code>{value}</Typography.Text>,
        },
        {
          title: "路由",
          dataIndex: "path",
          width: 160,
          render: (value: string | undefined) =>
            value ? <Typography.Text code>{value}</Typography.Text> : "—",
        },
        {
          title: "权限码",
          dataIndex: "permissionCode",
          width: 200,
          render: (value: string | undefined) =>
            value ? (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {value}
              </Typography.Text>
            ) : (
              "—"
            ),
        },
        { title: "排序", dataIndex: "sort", width: 70 },
        {
          title: "可见",
          dataIndex: "visible",
          width: 70,
          render: (value: boolean) =>
            value ? <Tag color="green">显示</Tag> : <Tag>隐藏</Tag>,
        },
        {
          title: "操作",
          key: "actions",
          width: 90,
          fixed: "right",
          render: (_value: unknown, record) => (
            <Space size={4}>
              <Button size="small" type="link" disabled={!canWrite} onClick={() => onEdit(record)}>
                编辑
              </Button>
            </Space>
          ),
        },
      ]}
    />
  );
}
