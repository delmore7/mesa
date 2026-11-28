/**
 * 我的权限码（account 子件，只读）：生效权限列表（多角色按 SCOPE_RANK 取最宽档）。
 * 交互基准：Directus 权限可视化提示（docs/requirements/ui-borrowing.md §5-4/5-5）。
 */
import type { ReactElement } from "react";
import { Card, Space, Table, Tag, Tooltip, Typography } from "antd";
import type { ColumnsType } from "antd/es/table";

import { SCOPE_LABEL, type DataScope, type IamOrg, type IamPermissionDef } from "../../../iam/model.ts";

/** 生效权限（已按角色合并、取最宽档），由 index.tsx 从 effectivePermissions 展开 */
export interface EffectiveGrant {
  code: string;
  scope: DataScope;
  orgIds?: string[];
}

export function PermissionTable({
  grants,
  defs,
  orgs,
}: {
  grants: EffectiveGrant[];
  defs: Map<string, IamPermissionDef>;
  orgs: Map<string, IamOrg>;
}): ReactElement {
  const columns: ColumnsType<EffectiveGrant> = [
    {
      title: "权限码",
      dataIndex: "code",
      render: (value: string) => {
        const description = defs.get(value)?.description;
        return (
          <Tooltip title={description || undefined}>
            <Typography.Text code style={{ fontSize: 12 }}>
              {value}
            </Typography.Text>
          </Tooltip>
        );
      },
    },
    {
      title: "数据范围",
      dataIndex: "scope",
      width: 150,
      render: (value: DataScope) => (
        <Tag color="blue" style={{ marginInlineEnd: 0 }}>
          {SCOPE_LABEL[value]}
        </Tag>
      ),
    },
    {
      title: "自定义组织",
      dataIndex: "orgIds",
      render: (value: string[] | undefined) =>
        value?.length ? value.map((id) => orgs.get(id)?.name ?? id).join("、") : "—",
    },
  ];

  return (
    <Card size="small" title={`我的权限码（${grants.length}）`}>
      <Space direction="vertical" size={8} style={{ width: "100%" }}>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          数据行可见范围由这些权限码的档位决定；修改请找管理员在配置台操作。
        </Typography.Text>
        <Table
          size="small"
          rowKey="code"
          columns={columns}
          dataSource={grants}
          pagination={false}
        />
      </Space>
    </Card>
  );
}
