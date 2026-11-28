/**
 * 出网请求日志抽屉：用于自证"只读"以及排查 PostgREST 语法问题。
 *
 * 这个文件被外壳**懒**加载（`AppLayout` 里 `lazy()`）：Table/Drawer 一旦静态进外壳，
 * rc-table 就落在首屏 chunk 里，而调试抽屉不是首屏。
 * 静态可读的部分（订阅钩子）在 `useRequestLog.ts`，别把它挪回来。
 */
import { type ReactElement } from "react";
import { Badge, Button, Drawer, Space, Table, Tag, Typography } from "antd";

import { requestLog, type LoggedRequest } from "../postgrest/requestLog.ts";
import { useRequestLog } from "./useRequestLog.ts";

export function RequestLogDrawer({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}): ReactElement {
  const entries = useRequestLog();
  const writeAttempts = entries.filter((entry) => entry.method !== "GET");

  return (
    <Drawer
      width={880}
      open={open}
      onClose={onClose}
      title={
        <Space>
          出网请求日志
          <Tag>共 {entries.length} 条</Tag>
          <Tag color={writeAttempts.length === 0 ? "green" : "red"}>
            写请求 {writeAttempts.length} 次
          </Tag>
        </Space>
      }
      extra={<Button onClick={() => requestLog.clear()}>清空</Button>}
    >
      <Space direction="vertical" size={12} style={{ width: "100%" }}>
        <Typography.Text type="secondary">
          平台只读模式下，这里应当全部是 GET；被拦截的写操作会以红色标注，且不会真正出网。
        </Typography.Text>
        <Table<LoggedRequest>
          size="small"
          rowKey="id"
          dataSource={entries}
          pagination={{ pageSize: 20, size: "small" }}
          columns={[
            {
              title: "方法",
              dataIndex: "method",
              width: 80,
              render: (value: string) => (
                <Tag color={value === "GET" ? "green" : "red"}>{value}</Tag>
              ),
            },
            {
              title: "状态",
              dataIndex: "status",
              width: 90,
              render: (value: number | undefined, record) =>
                record.error ? (
                  <Badge status="error" text={value ?? "—"} />
                ) : (
                  <Badge status="success" text={value ?? "—"} />
                ),
            },
            {
              title: "耗时",
              dataIndex: "durationMs",
              width: 80,
              render: (value: number | undefined) => (value === undefined ? "—" : `${value}ms`),
            },
            { title: "schema", dataIndex: "schema", width: 100 },
            {
              title: "URL",
              dataIndex: "url",
              render: (value: string) => (
                <Typography.Text code style={{ fontSize: 12, wordBreak: "break-all" }}>
                  {value}
                </Typography.Text>
              ),
            },
            {
              title: "错误",
              dataIndex: "error",
              width: 200,
              render: (value: string | undefined) =>
                value ? (
                  <Typography.Text type="danger" style={{ fontSize: 12 }}>
                    {value.slice(0, 160)}
                  </Typography.Text>
                ) : null,
            },
          ]}
        />
      </Space>
    </Drawer>
  );
}
