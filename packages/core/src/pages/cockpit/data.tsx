/**
 * 数据与模型（驾驶舱第五面，**只读**；P1 加模型详情抽屉）。
 *
 * 两条边界写在这里：
 *   - **不持凭据**：只显示「引用是否存在」（`hasCredential`），不显示引用名、更不显示值。
 *     驾驶舱是本机工具，但「本机」不等于「可以随便把部署细节打在屏幕上」。
 *   - **不连库**：这一面读的是描述符与模型声明，不做任何连接探测。
 *     连接测试属于 `datasource_test`（MCP）与 `modu check`，各有各的判据。
 */
import { useState, type ReactElement } from "react";
import { Alert, Card, Col, Descriptions, Drawer, Row, Space, Table, Tag, Tooltip, Typography } from "antd";

import type { CockpitDatasource, CockpitModel, CockpitSnapshot } from "../../cockpit/types.ts";

export function DataFace({ snapshot }: { snapshot: CockpitSnapshot }): ReactElement {
  const { data } = snapshot;
  const [model, setModel] = useState<CockpitModel | null>(null);

  return (
    <Space direction="vertical" size={12} style={{ width: "100%" }}>
      {data.problems.length > 0 ? (
        <Alert
          type="warning"
          showIcon
          message={`${data.problems.length} 处数据配置问题`}
          description={
            <Space direction="vertical" size={0}>
              {data.problems.map((problem) => (
                <Typography.Text key={problem} style={{ fontSize: 12 }}>{problem}</Typography.Text>
              ))}
            </Space>
          }
        />
      ) : null}
      <Row gutter={16}>
        <Col span={11}>
          <Card size="small" title={`数据源 ${data.datasources.length} 个`} style={{ height: "100%" }}>
            <Table
              size="small"
              rowKey="id"
              pagination={false}
              dataSource={data.datasources}
              columns={[
                { title: "id", dataIndex: "id", width: 120, render: (id: string) => <Typography.Text code style={{ fontSize: 12 }}>{id}</Typography.Text> },
                { title: "kind", dataIndex: "kind", width: 90, render: (kind: string) => <Tag>{kind}</Tag> },
                { title: "名称", dataIndex: "label", render: (label?: string) => label ?? <Typography.Text type="secondary">-</Typography.Text> },
                {
                  title: "读写",
                  dataIndex: "readOnly",
                  width: 76,
                  render: (readOnly: boolean) => (readOnly ? <Tag color="green">只读</Tag> : <Tag color="orange">可写</Tag>),
                },
                {
                  title: "凭据引用",
                  dataIndex: "hasCredential",
                  width: 96,
                  render: (has: boolean) => (
                    <Tooltip title="只看引用名在环境变量里存不存在；不显示引用名本身，更不显示值">
                      <Tag color={has ? "blue" : "default"}>{has ? "已配置" : "未配置"}</Tag>
                    </Tooltip>
                  ),
                },
                {
                  title: "校验",
                  dataIndex: "problems",
                  width: 70,
                  render: (problems: string[]) =>
                    problems.length === 0 ? <Tag color="green">ok</Tag> : <Tooltip title={problems.join("；")}><Tag color="red">{problems.length}</Tag></Tooltip>,
                },
              ]}
            />
          </Card>
        </Col>
        <Col span={13}>
          <Card size="small" title={`模型 ${data.models.length} 张表`} style={{ height: "100%" }}>
            <Table
              size="small"
              rowKey="id"
              pagination={false}
              dataSource={data.models}
              onRow={(row) => ({ onClick: () => setModel(row), style: { cursor: "pointer" } })}
              columns={[
                { title: "id", dataIndex: "id", width: 100, render: (id: string) => <Typography.Text code style={{ fontSize: 12 }}>{id}</Typography.Text> },
                { title: "表", dataIndex: "table", width: 120 },
                { title: "字段", dataIndex: "fields", width: 56 },
                { title: "关系", dataIndex: "relations", width: 56 },
                {
                  title: "字段名",
                  dataIndex: "fieldNames",
                  render: (names: string[], row: CockpitModel) => (
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {names.slice(0, 6).join(", ")}
                      {names.length > 6 ? ` …（共 ${row.fields}）` : ""}
                    </Typography.Text>
                  ),
                },
              ]}
            />
          </Card>
        </Col>
      </Row>
      <Alert
        type="info"
        showIcon
        message="这一面不连库"
        description="显示的是描述符与模型声明。要探活：MCP 的 datasource_test，或 modu check --project <目录>。物理库的迁移与种子由 serve / workbench 启动时执行。"
      />
      <DatasourceFootnotes datasources={data.datasources} />

      <Drawer open={Boolean(model)} width={640} onClose={() => setModel(null)} title={model ? `模型 · ${model.id}` : ""}>
        {model ? (
          <Space direction="vertical" size={12} style={{ width: "100%" }}>
            <Descriptions
              size="small"
              column={2}
              items={[
                { key: "id", label: "id", children: <Typography.Text code>{model.id}</Typography.Text> },
                { key: "table", label: "表", children: <Typography.Text code>{model.table}</Typography.Text> },
                { key: "fields", label: "字段", children: model.fields },
                { key: "relations", label: "关系", children: model.relations },
              ]}
            />
            <Card size="small" title="字段（只读）">
              <Table
                size="small"
                rowKey="name"
                pagination={false}
                dataSource={model.fieldDetails ?? []}
                locale={{ emptyText: "没有字段声明（models.json 里可能用的是 columns/fields 之外的键）" }}
                columns={[
                  { title: "字段", dataIndex: "name", width: 150, render: (name: string) => <Typography.Text code style={{ fontSize: 12 }}>{name}</Typography.Text> },
                  { title: "类型", dataIndex: "type", width: 100, render: (type?: string) => type ?? <Typography.Text type="secondary">-</Typography.Text> },
                  { title: "必填", dataIndex: "required", width: 64, render: (required?: boolean) => (required ? <Tag color="orange">是</Tag> : <Tag>否</Tag>) },
                  { title: "备注", dataIndex: "note", render: (note?: string) => note ?? <Typography.Text type="secondary">-</Typography.Text> },
                ]}
              />
            </Card>
            {(model.relationDetails ?? []).length > 0 ? (
              <Card size="small" title="关系（只读）">
                <Table
                  size="small"
                  rowKey={(row, index) => `${row.name ?? ""}-${row.to ?? ""}-${index}`}
                  pagination={false}
                  dataSource={model.relationDetails ?? []}
                  columns={[
                    { title: "名称", dataIndex: "name", render: (value?: string) => value ?? "-" },
                    { title: "目标", dataIndex: "to", render: (value?: string) => value ?? "-" },
                    { title: "类型", dataIndex: "kind", render: (value?: string) => value ?? "-" },
                  ]}
                />
              </Card>
            ) : null}
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              只读。字段/关系变更走项目模型 DSL（modu check → 迁移），不在这里改。
            </Typography.Text>
          </Space>
        ) : null}
      </Drawer>
    </Space>
  );
}

function DatasourceFootnotes({ datasources }: { datasources: CockpitDatasource[] }): ReactElement | null {
  const writable = datasources.filter((item) => !item.readOnly && !["pglite", "mock"].includes(item.kind));
  if (writable.length === 0) return null;
  return (
    <Alert
      type="warning"
      showIcon
      message={`${writable.length} 个外部数据源声明为可写`}
      description={`${writable.map((item) => item.id).join("、")} —— 写门禁只放行项目自有库（pglite/mock），外部源请置 readOnly: true，否则发布检查会阻断。`}
    />
  );
}
