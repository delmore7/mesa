/**
 * 关联用户卡：成员表 + 角色分布标签。
 */
import type { ReactElement } from "react";
import { Alert, Card, Space, Spin, Table, Tag, Tooltip } from "antd";
import { TeamOutlined } from "@ant-design/icons";

import { ValueCell } from "../../../components/ValueCell.tsx";
import { fieldLabel, type ResourceConfig } from "../../../lowcode/resourceStore.ts";
import { errorMessage } from "../../../components/format.ts";
import type { TableMeta } from "../../../postgrest/types.ts";

import { ORG_SCHEMA } from "./model.ts";

export function OrgMembersCard({
  memberMeta,
  memberConfig,
  members,
  roleCounts,
  loading,
  error,
}: {
  memberMeta: TableMeta | undefined;
  memberConfig: ResourceConfig | undefined;
  members: Array<Record<string, unknown>>;
  roleCounts: Array<[string, number]>;
  loading: boolean;
  error: unknown;
}): ReactElement {
  return (
    <Card
      size="small"
      title={
        <Space>
          <TeamOutlined />
          关联用户
          <Tag>{members.length}</Tag>
          {roleCounts.map(([role, count]) => (
            <Tag key={role} color="blue">
              {role} {count}
            </Tag>
          ))}
        </Space>
      }
    >
      {error ? (
        <Alert type="error" showIcon message={errorMessage(error)} />
      ) : (
        <Spin spinning={loading}>
          <Table<Record<string, unknown>>
            size="small"
            rowKey={(record) => `${record.org_id}-${record.user_id}-${record.role_key}`}
            dataSource={members}
            pagination={false}
            locale={{ emptyText: "该组织未关联用户" }}
            columns={["org_id", "user_id", "role_key"].map((name) => {
              const column = memberMeta?.columns.find((item) => item.name === name);
              const label = fieldLabel(memberConfig, name);
              return {
                title: column?.description ? (
                  <Tooltip title={`${name} · ${column.description}`}>{label}</Tooltip>
                ) : (
                  label
                ),
                dataIndex: name,
                key: name,
                render: (value: unknown) => (
                  <ValueCell value={value} column={column} schema={ORG_SCHEMA} />
                ),
              };
            })}
          />
        </Spin>
      )}
    </Card>
  );
}

/** 角色分布（纯函数） */
export function countRoles(rows: Array<Record<string, unknown>>): Array<[string, number]> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const role = String(row.role_key ?? "未标注");
    counts.set(role, (counts.get(role) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
}
