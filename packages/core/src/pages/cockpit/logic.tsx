/**
 * 规则与测试结果（驾驶舱第四面，**只读**；P1 加只读语义摘要）。
 *
 * 只读 + 显示测试结果，是本轮口径（任务卡 §7-2 挂起「规则自然语言句子层与规则编辑」）。
 * 这里做的是**确定性渲染**：把条件/动作对象压成短句，不是自然语言生成，也没有编辑入口。
 *
 * 一个刻意的不作为：**不显示「通过」**当我们根本没有运行记录时。
 * `lastRun` 缺失就写「未记录」，因为「没跑过」和「跑通了」在发布决策上是两件事。
 */
import { useState, type ReactElement } from "react";
import { Alert, Card, Col, Descriptions, Drawer, Row, Space, Table, Tag, Typography } from "antd";

import type { CockpitLogicEntry, CockpitSnapshot, CockpitTestEntry } from "../../cockpit/types.ts";

const KIND_LABEL: Record<string, string> = {
  rule: "规则",
  machine: "状态机",
  command: "命令",
  integration: "集成",
  schedule: "调度",
};

const KIND_COLOR: Record<string, string> = {
  rule: "blue",
  machine: "purple",
  command: "green",
  integration: "cyan",
  schedule: "orange",
};

export function LogicFace({ snapshot }: { snapshot: CockpitSnapshot }): ReactElement {
  const { logic } = snapshot;
  const [detail, setDetail] = useState<CockpitLogicEntry | null>(null);

  return (
    <Space direction="vertical" size={12} style={{ width: "100%" }}>
      {logic.problems.length > 0 ? (
        <Alert
          type="error"
          showIcon
          message={`${logic.problems.length} 处逻辑问题`}
          description={
            <Space direction="vertical" size={0}>
              {logic.problems.slice(0, 10).map((problem) => (
                <Typography.Text key={problem} style={{ fontSize: 12 }}>{problem}</Typography.Text>
              ))}
            </Space>
          }
        />
      ) : null}
      <Row gutter={16}>
        <Col span={14}>
          <Card size="small" title={`逻辑 ${logic.entries.length} 条`} style={{ height: "100%" }}>
            <Table
              size="small"
              rowKey={(row) => `${row.kind}:${row.id}`}
              pagination={false}
              dataSource={logic.entries}
              onRow={(row) => ({ onClick: () => setDetail(row), style: { cursor: "pointer" } })}
              columns={[
                { title: "类型", dataIndex: "kind", width: 80, render: (kind: string) => <Tag color={KIND_COLOR[kind]}>{KIND_LABEL[kind] ?? kind}</Tag> },
                { title: "id", dataIndex: "id", width: 150, render: (id: string) => <Typography.Text code style={{ fontSize: 12 }}>{id}</Typography.Text> },
                { title: "名称", dataIndex: "name" },
                { title: "结构", dataIndex: "detail", render: (detail: string) => <Typography.Text type="secondary" style={{ fontSize: 12 }}>{detail}</Typography.Text> },
                {
                  title: "启用",
                  dataIndex: "enabled",
                  width: 70,
                  render: (enabled: boolean) => (enabled ? <Tag color="green">是</Tag> : <Tag>否</Tag>),
                },
              ]}
            />
          </Card>
        </Col>
        <Col span={10}>
          <Card size="small" title={`测试工件 ${logic.tests.length} 个`} style={{ height: "100%" }}>
            <Table
              size="small"
              rowKey="file"
              pagination={false}
              dataSource={logic.tests}
              columns={[
                { title: "文件", dataIndex: "file", ellipsis: true, render: (file: string) => <Typography.Text style={{ fontSize: 12 }}>{file}</Typography.Text> },
                { title: "归属", dataIndex: "owner", width: 100, render: (owner?: string) => owner ?? <Typography.Text type="secondary">-</Typography.Text> },
                { title: "用例", dataIndex: "cases", width: 56 },
                {
                  title: "最近运行",
                  dataIndex: "lastRun",
                  width: 120,
                  render: (lastRun?: CockpitTestEntry["lastRun"]) =>
                    lastRun ? (
                      <Space size={4}>
                        <Tag color={lastRun.failed > 0 ? "red" : "green"}>{lastRun.passed} 通过</Tag>
                        {lastRun.failed > 0 ? <Tag color="red">{lastRun.failed} 失败</Tag> : null}
                      </Space>
                    ) : (
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>未记录</Typography.Text>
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
        message="测试只在 CLI 里跑"
        description={
          <Space direction="vertical" size={2}>
            <Typography.Text style={{ fontSize: 12 }}>node scripts/modu.mjs test &lt;项目目录&gt; —— 驾驶舱只显示工件与最近一次的结果，不在这里触发运行。</Typography.Text>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              运行记录位置：{logic.testRunFile ?? "还没有落盘（modu test 目前只打印；本面会如实显示「未记录」）"}
            </Typography.Text>
          </Space>
        }
      />
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        规则的条件/动作以结构摘要展示；自然语言句子层与规则编辑本轮不做（编排越界，见任务卡 §7）。
      </Typography.Text>

      <Drawer open={Boolean(detail)} width={620} onClose={() => setDetail(null)} title={detail ? `${KIND_LABEL[detail.kind] ?? detail.kind} · ${detail.name}` : ""}>
        {detail ? (
          <Space direction="vertical" size={12} style={{ width: "100%" }}>
            <Descriptions
              size="small"
              column={2}
              items={[
                { key: "id", label: "id", children: <Typography.Text code>{detail.id}</Typography.Text> },
                { key: "kind", label: "类型", children: <Tag color={KIND_COLOR[detail.kind]}>{KIND_LABEL[detail.kind] ?? detail.kind}</Tag> },
                { key: "enabled", label: "启用", children: detail.enabled ? <Tag color="green">是</Tag> : <Tag>否</Tag> },
                { key: "detail", label: "结构", children: detail.detail },
              ]}
            />
            <Card size="small" title="条件（只读摘要）">
              {detail.conditions && detail.conditions.length > 0 ? (
                <Space direction="vertical" size={4} style={{ width: "100%" }}>
                  {detail.conditions.map((condition, index) => (
                    <Typography.Text key={`${index}-${condition}`} style={{ fontSize: 12 }}>
                      {index + 1}. {condition}
                    </Typography.Text>
                  ))}
                </Space>
              ) : (
                <Typography.Text type="secondary">没有可展示的条件（或该类型不适用）</Typography.Text>
              )}
            </Card>
            <Card size="small" title="动作（只读摘要）">
              {detail.actions && detail.actions.length > 0 ? (
                <Space direction="vertical" size={4} style={{ width: "100%" }}>
                  {detail.actions.map((action, index) => (
                    <Typography.Text key={`${index}-${action}`} style={{ fontSize: 12 }}>
                      {index + 1}. {action}
                    </Typography.Text>
                  ))}
                </Space>
              ) : (
                <Typography.Text type="secondary">没有可展示的动作（或该类型不适用）</Typography.Text>
              )}
            </Card>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              只读。规则编辑与自然语言句子层仍挂起；要改规则走 MCP/Agent 提案。
            </Typography.Text>
          </Space>
        ) : null}
      </Drawer>
    </Space>
  );
}
