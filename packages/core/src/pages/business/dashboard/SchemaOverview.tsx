/**
 * 各 schema 概览：每个 schema 一张内嵌卡，列出表/视图及元信息。
 */
import type { ReactElement } from "react";
import { Card, Col, Empty, Row, Space, Table, Tag, Typography } from "antd";
import { DatabaseOutlined } from "@ant-design/icons";

import { useCatalog } from "../../../catalog/catalogStore.ts";
import { applyHref } from "../../../router/hashRouter.tsx";
import type { TableMeta } from "../../../postgrest/types.ts";

/**
 * 概览里**不展示 mock 示例 schema**：`demo` 是离线样例数据（订单/客户/工单），
 * 不是客户的库。基础工程的总览应只反映真实接入的数据面。
 * 需要看示例表时可显式打开 `#/demo:demo.orders`，或在数据源页查看。
 */
export function SchemaOverview(): ReactElement {
  const catalog = useCatalog();
  const schemas = catalog.schemas.filter((schema) => schema.name !== "demo");

  return (
    <Card size="small" title="各 schema 概览">
      {schemas.length === 0 ? (
        <Empty description="还没有加载任何 schema" />
      ) : (
        <Row gutter={16}>
          {schemas.map((schema) => (
            <Col key={schema.name} xs={24} md={12}>
              <Card
                size="small"
                type="inner"
                title={
                  <Space>
                    <DatabaseOutlined />
                    {schema.name}
                    <Tag>{schema.tables.length} 个对象</Tag>
                  </Space>
                }

              >
                <Table<TableMeta>
                  size="small"
                  rowKey={(record) => `${record.schema}.${record.name}`}
                  pagination={{ pageSize: 8, size: "small", showSizeChanger: false }}
                  dataSource={schema.tables}
                  columns={[
                    {
                      title: "对象",
                      dataIndex: "name",
                      render: (value: string, record) => (
                        <a
                          href={`#/${record.schema}.${record.name}`}
                          onClick={(event) => {
                            event.preventDefault();
                            applyHref(`#/${record.schema}.${record.name}`);
                          }}
                        >
                          {value}
                        </a>
                      ),
                    },
                    {
                      title: "类型",
                      dataIndex: "kind",
                      width: 80,
                      render: (value: string) =>
                        value === "view" ? <Tag color="purple">视图</Tag> : <Tag color="blue">表</Tag>,
                    },
                    {
                      title: "列数",
                      width: 70,
                      render: (_value, record) => record.columns.length,
                    },
                    {
                      title: "主键",
                      width: 160,
                      render: (_value, record) =>
                        record.primaryKey.length > 0 ? (
                          <Typography.Text code style={{ fontSize: 12 }}>
                            {record.primaryKey.join(", ")}
                          </Typography.Text>
                        ) : (
                          <Typography.Text type="secondary">无</Typography.Text>
                        ),
                    },
                  ]}
                />
              </Card>
            </Col>
          ))}
        </Row>
      )}
    </Card>
  );
}
