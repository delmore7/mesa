/**
 * 角色列表：只渲染，动作上抛。
 */
import type { ReactElement } from "react";
import { Button, Popconfirm, Space, Table, Tag, Typography } from "antd";

import {
  SYSTEM_SCOPE_LABEL,
  SYSTEM_STATUS_LABEL,
  type SystemRole,
} from "../../../system/types.ts";

export function RoleTable({
  roles,
  memberCount,
  permissionCount,
  canWrite,
  onEdit,
  onDelete,
}: {
  roles: SystemRole[];
  memberCount: (role: SystemRole) => number;
  permissionCount: (role: SystemRole) => number;
  canWrite: boolean;
  onEdit: (role: SystemRole) => void;
  onDelete: (role: SystemRole) => void;
}): ReactElement {
  return (
    <Table<SystemRole>
      size="small"
      rowKey="id"
      dataSource={roles}
      pagination={false}
      scroll={{ x: 860 }}
      columns={[
        {
          title: "标识",
          dataIndex: "code",
          width: 150,
          render: (value: string) => <Typography.Text code>{value}</Typography.Text>,
        },
        { title: "名称", dataIndex: "name", width: 140 },
        {
          title: "来源",
          key: "origin",
          width: 150,
          render: (_value: unknown, record: SystemRole) => (
            <Space size={4} wrap>
              {record.isBuiltin ? <Tag>内置</Tag> : <Tag color="blue">自定义</Tag>}
              {record.isProtected ? <Tag color="magenta">受保护</Tag> : null}
            </Space>
          ),
        },
        {
          title: "权限码",
          key: "permissions",
          width: 90,
          render: (_value: unknown, record: SystemRole) => {
            const count = permissionCount(record);
            return count === 0 ? <Typography.Text type="secondary">0</Typography.Text> : <Tag color="blue">{count}</Tag>;
          },
        },
        {
          title: "数据范围",
          dataIndex: "dataScope",
          width: 130,
          render: (value: SystemRole["dataScope"]) =>
            value ? (
              SYSTEM_SCOPE_LABEL[value] ?? value
            ) : (
              <Typography.Text type="secondary">按权限矩阵</Typography.Text>
            ),
        },
        {
          title: "成员",
          key: "members",
          width: 80,
          render: (_value: unknown, record: SystemRole) => memberCount(record),
        },
        {
          title: "状态",
          dataIndex: "status",
          width: 90,
          render: (value: SystemRole["status"]) => (
            <Tag color={value === "active" ? "green" : "red"}>{SYSTEM_STATUS_LABEL[value]}</Tag>
          ),
        },
        {
          title: "描述",
          dataIndex: "description",
          ellipsis: true,
          render: (value: string | undefined) =>
            value ? value : <Typography.Text type="secondary">—</Typography.Text>,
        },
        {
          title: "操作",
          key: "actions",
          width: 140,
          fixed: "right",
          render: (_value: unknown, record: SystemRole) => {
            const deletable = !record.isBuiltin && !record.isProtected && memberCount(record) === 0;
            return (
              <Space size={4}>
                <Button size="small" type="link" disabled={!canWrite} onClick={() => onEdit(record)}>
                  编辑
                </Button>
                <Popconfirm
                  title={`删除角色 ${record.name}？`}
                  description={
                    deletable
                      ? "删除后不可恢复。"
                      : record.isProtected
                        ? "受保护角色不可删除。"
                        : record.isBuiltin
                          ? "内置角色不可删除（可停用）。"
                          : "该角色还有成员，请先解绑。"
                  }
                  okText="删除"
                  okButtonProps={{ danger: true }}
                  cancelText="取消"
                  disabled={!canWrite || !deletable}
                  onConfirm={() => onDelete(record)}
                >
                  <Button size="small" type="link" danger disabled={!canWrite || !deletable}>
                    删除
                  </Button>
                </Popconfirm>
              </Space>
            );
          },
        },
      ]}
    />
  );
}
