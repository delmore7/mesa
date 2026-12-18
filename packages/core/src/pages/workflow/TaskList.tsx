/** 待办 / 已办 / 已发起 列表。 */
import type { ReactElement } from "react";
import { Button, Space, Table, Tag, Typography } from "antd";

import { wfStatusColor, wfStatusLabel, type WfInstanceRow, type WfTaskRow } from "./api.ts";

function shortTime(value: string | undefined): string {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${date.getMonth() + 1}月${date.getDate()}日 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function TaskTable(props: {
  rows: WfTaskRow[];
  loading: boolean;
  emptyText: string;
  showStatus?: boolean;
  definitionName: (key: string) => string;
  userLabel: (id: string) => string;
  onOpen: (instanceId: string) => void;
}): ReactElement {
  return (
    <Table<WfTaskRow>
      rowKey="id"
      size="middle"
      loading={props.loading}
      dataSource={props.rows}
      pagination={{ pageSize: 10, hideOnSinglePage: true }}
      locale={{ emptyText: props.emptyText }}
      columns={[
        {
          title: "流程 / 节点",
          dataIndex: "definition_key",
          render: (_value, row) => (
            <div>
              <Typography.Text strong>{props.definitionName(row.definition_key)}</Typography.Text>
              <div>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {row.name} · {row.node_id}
                </Typography.Text>
              </div>
            </div>
          ),
        },
        { title: "单号", dataIndex: "business_key", width: 180 },
        { title: "处理人", dataIndex: "assignee", width: 140, render: (value) => props.userLabel(String(value)) },
        ...(props.showStatus
          ? [
              {
                title: "状态",
                dataIndex: "status",
                width: 110,
                render: (value: string) => <Tag color={wfStatusColor(value)}>{wfStatusLabel(value)}</Tag>,
              },
            ]
          : []),
        {
          title: "操作",
          key: "actions",
          width: 100,
          render: (_value, row) => (
            <Button size="small" type="link" onClick={() => props.onOpen(row.instance_id)}>
              查看
            </Button>
          ),
        },
      ]}
    />
  );
}

export function InstanceTable(props: {
  rows: WfInstanceRow[];
  loading: boolean;
  emptyText: string;
  definitionName: (key: string) => string;
  userLabel: (id: string) => string;
  onOpen: (instanceId: string) => void;
}): ReactElement {
  return (
    <Table<WfInstanceRow>
      rowKey="id"
      size="middle"
      loading={props.loading}
      dataSource={props.rows}
      pagination={{ pageSize: 10, hideOnSinglePage: true }}
      locale={{ emptyText: props.emptyText }}
      columns={[
        {
          title: "流程",
          dataIndex: "definition_key",
          render: (_value, row) => (
            <Space direction="vertical" size={0}>
              <Typography.Text strong>{props.definitionName(row.definition_key)}</Typography.Text>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {row.definition_key}
              </Typography.Text>
            </Space>
          ),
        },
        { title: "单号", dataIndex: "business_key", width: 200 },
        {
          title: "状态",
          dataIndex: "status",
          width: 110,
          render: (value) => <Tag color={wfStatusColor(String(value))}>{wfStatusLabel(String(value))}</Tag>,
        },
        { title: "发起人", dataIndex: "initiator", width: 140, render: (value) => (value ? props.userLabel(String(value)) : "-") },
        { title: "更新时间", dataIndex: "updated_at", width: 160, render: (value) => shortTime(value as string | undefined) },
        {
          title: "操作",
          key: "actions",
          width: 100,
          render: (_value, row) => (
            <Button size="small" type="link" onClick={() => props.onOpen(row.id)}>
              查看
            </Button>
          ),
        },
      ]}
    />
  );
}
