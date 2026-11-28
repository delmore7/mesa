/**
 * 项目总览（驾驶舱第一面，P1 原型化 2026-11-04）。
 *
 * 这一面回答三个问题，顺序就是人打开驾驶舱的顺序：
 *   1. 这是哪个项目、走到哪一步（四阶段进度轨）；
 *   2. 现在有什么事要做（`nextSteps`，每条要么能跳面、要么给可复制命令）；
 *   3. 最近发生过什么（审计倒序）——「今天没发生什么」与「审计没读出来」要能分得开。
 *
 * 自检结果（`health`）是**证据**，不是待办：放右侧，按 fail/warn/ok 分色。
 */
import { useEffect, useState, type ReactElement } from "react";
import { App as AntdApp, Button, Card, Col, Descriptions, Empty, List, Row, Space, Tag, Timeline, Tooltip, Typography } from "antd";
import { ArrowRightOutlined, CopyOutlined, ExportOutlined } from "@ant-design/icons";

import type { CockpitNextStep, CockpitProgressStage, CockpitSnapshot } from "../../cockpit/types.ts";
import { statusColor } from "./status.ts";
import { loadAttention, type AttentionPayload } from "./api.ts";
import type { CockpitView } from "./frame.tsx";

const STAGE_COLOR: Record<CockpitProgressStage["status"], string> = {
  done: "#1c6553",
  active: "#a9691f",
  todo: "#b9b3a6",
  blocked: "#a9463b",
};

const STAGE_LABEL: Record<CockpitProgressStage["status"], string> = {
  done: "已完成",
  active: "进行中",
  todo: "待开始",
  blocked: "有阻断",
};

export function OverviewFace({
  snapshot,
  onNavigate,
}: {
  snapshot: CockpitSnapshot;
  onRefresh?: () => void;
  onNavigate?: (view: CockpitView) => void;
}): ReactElement {
  const { message } = AntdApp.useApp();
  const [attention, setAttention] = useState<AttentionPayload | null>(null);
  useEffect(() => {
    void loadAttention().then((result) => {
      if (result && "buckets" in result) setAttention(result);
    });
  }, []);
  const { overview } = snapshot;
  const kpis = [
    { label: "页面", value: overview.counts.pages, hint: `${snapshot.pages.unlinked.length} 个未挂菜单` },
    { label: "规则 / 命令", value: overview.counts.rules + overview.counts.commands, hint: `${overview.counts.machines} 个状态机` },
    { label: "测试工件", value: overview.counts.tests, hint: overview.counts.tests > 0 ? "在 CLI 里运行" : "还没有用例" },
    { label: "待审提案", value: overview.proposals.pending, hint: `${overview.proposals.total} 份总数` },
    { label: "数据源", value: overview.counts.datasources, hint: `${overview.counts.models} 个模型` },
    { label: "环境", value: overview.envs.length, hint: overview.envs.length > 0 ? "UAT/预发" : "还没有派生环境" },
  ];

  const copy = async (command: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(command);
      message.success(`已复制：${command}`);
    } catch {
      message.warning(`复制失败，请手动执行：${command}`);
    }
  };

  const stepAction = (step: CockpitNextStep): ReactElement | null => {
    if (step.command) {
      return (
        <Space size={6} wrap>
          <Typography.Text code style={{ fontSize: 12 }}>{step.command}</Typography.Text>
          <Button size="small" icon={<CopyOutlined />} onClick={() => void copy(step.command!)}>
            复制
          </Button>
        </Space>
      );
    }
    if (step.section && onNavigate) {
      return (
        <Button size="small" type="link" onClick={() => onNavigate(step.section as CockpitView)}>
          去看看 <ArrowRightOutlined />
        </Button>
      );
    }
    return null;
  };

  return (
    <Space direction="vertical" size={16} style={{ width: "100%" }}>
      {attention && Object.values(attention.totals).some((count) => count > 0) ? (
        <Card
          size="small"
          title="需要你处理"
          extra={<Typography.Text type="secondary">按原因分桶 · 派生不落盘</Typography.Text>}
        >
          <Space direction="vertical" size={6} style={{ width: "100%" }}>
            {attention.buckets
              .filter((bucket) => bucket.items.length > 0)
              .map((bucket) => (
                <div key={bucket.id}>
                  <Typography.Text strong>
                    {bucket.label}（{bucket.items.length}）
                  </Typography.Text>
                  <List
                    size="small"
                    dataSource={bucket.items.slice(0, 3)}
                    renderItem={(item) => (
                      <List.Item style={{ padding: "2px 0", border: "none" }}>
                        <Typography.Text code style={{ fontSize: 12 }}>
                          {item.id}
                        </Typography.Text>{" "}
                        <Typography.Text style={{ fontSize: 12 }}>{item.why}</Typography.Text>
                      </List.Item>
                    )}
                  />
                </div>
              ))}
          </Space>
        </Card>
      ) : null}
      <Card size="small" title="项目推进">
        <div style={{ display: "flex", gap: 8, alignItems: "stretch" }}>
          {overview.progress.map((stage, index) => (
            <div key={stage.id} style={{ flex: 1, display: "flex", alignItems: "center", gap: 8 }}>
              <div
                style={{
                  flex: 1,
                  border: `1px solid ${STAGE_COLOR[stage.status]}`,
                  borderLeft: `4px solid ${STAGE_COLOR[stage.status]}`,
                  borderRadius: 8,
                  padding: "8px 10px",
                  background: "#fffdf8",
                }}
              >
                <Space size={6} align="center">
                  <span style={{ width: 8, height: 8, borderRadius: 4, background: STAGE_COLOR[stage.status], display: "inline-block" }} />
                  <Typography.Text strong style={{ fontSize: 13 }}>{stage.label}</Typography.Text>
                  <Tag style={{ marginInlineStart: 0 }} color={stage.status === "done" ? "green" : stage.status === "blocked" ? "red" : stage.status === "active" ? "orange" : "default"}>
                    {STAGE_LABEL[stage.status]}
                  </Tag>
                </Space>
                <Typography.Text type="secondary" style={{ fontSize: 11, display: "block", marginTop: 2 }}>
                  {stage.detail}
                </Typography.Text>
              </div>
              {index < overview.progress.length - 1 ? <span style={{ color: "#c9c2b4" }}>→</span> : null}
            </div>
          ))}
        </div>
      </Card>

      <Row gutter={16}>
        <Col span={15}>
          <Card
            size="small"
            title="接下来做什么"
            extra={
              overview.project.workbenchUrl ? (
                <Button
                  size="small"
                  icon={<ExportOutlined />}
                  href={overview.project.workbenchUrl}
                  target="_blank"
                  rel="noreferrer"
                >
                  打开业务端
                </Button>
              ) : null
            }
            style={{ height: "100%" }}
          >
            <List
              size="small"
              dataSource={overview.nextSteps}
              renderItem={(step) => (
                <List.Item actions={[stepAction(step)].filter(Boolean) as ReactElement[]}>
                  <Space size={8} align="start">
                    <Tag
                      color={
                        step.severity === "ok"
                          ? "green"
                          : step.severity === "warn"
                            ? "orange"
                            : step.severity === "fail"
                              ? "red"
                              : "blue"
                      }
                    >
                      {step.severity === "ok" ? "就绪" : step.severity === "warn" ? "待办" : step.severity === "fail" ? "阻断" : "提示"}
                    </Tag>
                    <Typography.Text>{step.text}</Typography.Text>
                  </Space>
                </List.Item>
              )}
            />
          </Card>
        </Col>
        <Col span={9}>
          <Card size="small" title="项目自检" style={{ height: "100%" }}>
            <List
              size="small"
              dataSource={overview.health}
              renderItem={(item) => (
                <List.Item>
                  <Space size={6} wrap>
                    <Tag color={statusColor(item.status)}>{item.status}</Tag>
                    <Typography.Text style={{ fontSize: 13 }}>{item.label}</Typography.Text>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>{item.detail}</Typography.Text>
                  </Space>
                </List.Item>
              )}
            />
          </Card>
        </Col>
      </Row>

      <Card size="small">
        <Row gutter={0}>
          {kpis.map((kpi) => (
            <Col key={kpi.label} flex="1" style={{ padding: "0 12px", borderLeft: "1px solid #f0ede4" }}>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>{kpi.label}</Typography.Text>
              <div style={{ fontSize: 24, fontWeight: 650, lineHeight: 1.25 }}>{kpi.value}</div>
              <Typography.Text type="secondary" style={{ fontSize: 11 }}>{kpi.hint}</Typography.Text>
            </Col>
          ))}
        </Row>
      </Card>

      <Row gutter={16}>
        <Col span={15}>
          <Card size="small" title="最近变更（审计）" style={{ height: "100%" }}>
            {overview.recent.length === 0 ? (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description="还没有任何审计记录（不是读失败：.modu/audit/ 里没有文件）"
              />
            ) : (
              <Timeline
                items={overview.recent.map((entry) => ({
                  color: entry.action.includes("reject") || entry.action.includes("failed") ? "red" : "blue",
                  children: (
                    <Space direction="vertical" size={0}>
                      <Typography.Text style={{ fontSize: 13 }}>{entry.action}</Typography.Text>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {new Date(entry.ts).toLocaleString()} · {entry.actor}
                        {entry.summary ? ` · ${entry.summary}` : ""}
                      </Typography.Text>
                    </Space>
                  ),
                }))}
              />
            )}
          </Card>
        </Col>
        <Col span={9}>
          <Card size="small" title="项目" style={{ height: "100%" }}>
            <Descriptions
              size="small"
              column={1}
              items={[
                { key: "id", label: "id", children: overview.project.id },
                { key: "title", label: "名称", children: overview.project.title ?? overview.project.name ?? "-" },
                { key: "auth", label: "认证档", children: overview.project.auth ?? "-" },
                { key: "features", label: "features", children: (overview.project.features ?? []).join(" · ") || "-" },
                { key: "dir", label: "目录", children: <Typography.Text copyable code style={{ fontSize: 11 }}>{overview.project.dir}</Typography.Text> },
              ]}
            />
          </Card>
        </Col>
      </Row>

      <Card size="small" title="环境（UAT / 预发）">
        {overview.envs.length === 0 ? (
          <Space direction="vertical" size={2}>
            <Typography.Text>还没有派生环境。</Typography.Text>
            <Typography.Text code style={{ fontSize: 12 }}>modu env create uat --project &lt;目录&gt;</Typography.Text>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              改动先落到 UAT 目录，点得通再晋升到 prod。
            </Typography.Text>
          </Space>
        ) : (
          <List
            size="small"
            dataSource={overview.envs}
            renderItem={(env) => (
              <List.Item>
                <Space direction="vertical" size={0}>
                  <Space>
                    <Tag color={env.exists ? "green" : "red"}>{env.name}</Tag>
                    <Typography.Text style={{ fontSize: 12 }}>{env.appId}</Typography.Text>
                    {env.exists ? null : <Tag color="red">目录已不存在</Tag>}
                  </Space>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }} code>{env.dir}</Typography.Text>
                </Space>
              </List.Item>
            )}
          />
        )}
      </Card>

      <Tooltip title="驾驶舱只评审，不写配置；应用与晋升走 CLI">
        <Typography.Text type="secondary" style={{ fontSize: 11 }}>
          提示：批准 != 应用。批准后仍需 modu change apply，再 modu env promote。
        </Typography.Text>
      </Tooltip>
    </Space>
  );
}
