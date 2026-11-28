/**
 * 用户列表：只渲染，动作全部通过回调上抛（与 studio IAM 的 UserTable 同风格）。
 */
import type { ReactElement } from "react";
import { Button, Popconfirm, Space, Table, Tag, Typography } from "antd";

import {
  SYSTEM_STATUS_LABEL,
  type SystemRole,
  type SystemUser,
} from "../../../system/types.ts";

export function UserTable({
  users,
  roles,
  orgName,
  canWrite,
  onEdit,
  onToggleStatus,
  onDelete,
}: {
  users: SystemUser[];
  roles: SystemRole[];
  orgName: (code?: string) => string;
  canWrite: boolean;
  onEdit: (user: SystemUser) => void;
  onToggleStatus: (user: SystemUser) => void;
  onDelete: (user: SystemUser) => void;
}): ReactElement {
  const roleName = (code: string): { name: string; protected: boolean } => {
    const role = roles.find((item) => item.code === code);
    return { name: role?.name ?? code, protected: role?.isProtected ?? false };
  };

  return (
    <Table<SystemUser>
      size="small"
      rowKey="id"
      dataSource={users}
      pagination={users.length > 20 ? { pageSize: 20, showSizeChanger: false } : false}
      scroll={{ x: 1120 }}
      columns={[
        {
          title: "用户名",
          dataIndex: "username",
          width: 130,
          render: (value: string) => <Typography.Text code>{value}</Typography.Text>,
        },
        { title: "姓名", dataIndex: "nickname", width: 110 },
        {
          title: "角色",
          dataIndex: "roleCodes",
          width: 190,
          render: (codes: string[]) =>
            codes.length === 0 ? (
              <Typography.Text type="secondary">未分配</Typography.Text>
            ) : (
              <Space size={4} wrap>
                {codes.map((code) => {
                  const meta = roleName(code);
                  return (
                    <Tag key={code} color={meta.protected ? "magenta" : "blue"}>
                      {meta.name}
                    </Tag>
                  );
                })}
              </Space>
            ),
        },
        {
          title: "主组织",
          dataIndex: "orgCode",
          width: 140,
          render: (value: string | undefined) => (
            <Typography.Text>{orgName(value)}</Typography.Text>
          ),
        },
        {
          title: "联系方式",
          key: "contact",
          width: 150,
          render: (_value: unknown, record: SystemUser) => (
            <Space direction="vertical" size={0}>
              {record.email ? <Typography.Text>{record.email}</Typography.Text> : null}
              {record.mobile ? (
                <Typography.Text type="secondary">{record.mobile}</Typography.Text>
              ) : null}
              {!record.email && !record.mobile ? (
                <Typography.Text type="secondary">—</Typography.Text>
              ) : null}
            </Space>
          ),
        },
        {
          title: "状态",
          dataIndex: "status",
          width: 80,
          render: (value: SystemUser["status"]) => (
            <Tag color={value === "active" ? "green" : "red"}>{SYSTEM_STATUS_LABEL[value]}</Tag>
          ),
        },
        {
          title: "更新时间",
          dataIndex: "updatedAt",
          width: 150,
          render: (value: string) => (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {new Date(value).toLocaleString("zh-CN", { hour12: false })}
            </Typography.Text>
          ),
        },
        {
          title: "操作",
          key: "actions",
          width: 170,
          render: (_value: unknown, record: SystemUser) => (
            <Space size={4}>
              <Button size="small" type="link" disabled={!canWrite} onClick={() => onEdit(record)}>
                编辑
              </Button>
              <Button
                size="small"
                type="link"
                disabled={!canWrite}
                onClick={() => onToggleStatus(record)}
              >
                {record.status === "active" ? "停用" : "启用"}
              </Button>
              <Popconfirm
                title={`删除用户 ${record.username}？`}
                description="删除后该账号无法登录，且不可恢复。"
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
