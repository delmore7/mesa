/** 审批详情抽屉：表单数据、审批记录、事件时间线、通过/驳回/撤回。 */
import { useCallback, useEffect, useMemo, useState, type ReactElement } from "react";
import { Alert, Button, Descriptions, Drawer, Input, Popconfirm, Space, Spin, Table, Tag, Timeline, Typography, message } from "antd";

import { iamStore } from "../../iam/store.ts";
import {
  eventLabel,
  wfApi,
  wfStatusColor,
  wfStatusLabel,
  type WfDefinition,
  type WfInstanceDetail,
  type WfTaskRow,
} from "./api.ts";

type ExtraTask = WfTaskRow & { comment?: string; decided_at?: string; decided_by?: string };

function formatValue(value: unknown): string {
  if (value === undefined || value === null || value === "") return "-";
  if (Array.isArray(value)) return value.map((item) => formatValue(item)).join("、");
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function payloadSummary(payload: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const key of ["actor", "node", "task", "comment", "reason", "from", "to", "text"]) {
    const value = payload[key];
    if (value !== undefined && value !== null && String(value) !== "") parts.push(`${key}: ${String(value)}`);
  }
  return parts.join(" · ");
}

export function InstanceDrawer(props: {
  instanceId: string | null;
  onClose: () => void;
  onChanged: () => void;
}): ReactElement {
  const [detail, setDetail] = useState<WfInstanceDetail | null>(null);
  const [definition, setDefinition] = useState<WfDefinition | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [comment, setComment] = useState("");
  const [acting, setActing] = useState(false);
  const me = iamStore.currentUserId() ?? "";

  const load = useCallback(async (): Promise<void> => {
    if (!props.instanceId) return;
    setLoading(true);
    setError(null);
    try {
      const body = await wfApi<WfInstanceDetail>(`/api/workflow/instances/${encodeURIComponent(props.instanceId)}`);
      setDetail(body);
      const version = body.instance.definition_version;
      try {
        const defBody = await wfApi<{ definition: WfDefinition }>(
          `/api/workflow/definitions/${encodeURIComponent(body.instance.definition_key)}${version ? `?version=${encodeURIComponent(version)}` : ""}`,
        );
        setDefinition(defBody.definition);
      } catch {
        setDefinition(null);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, [props.instanceId]);

  useEffect(() => {
    setDetail(null);
    setDefinition(null);
    setComment("");
    if (props.instanceId) void load();
  }, [props.instanceId, load]);

  const labels = useMemo(() => {
    const map = new Map<string, string>();
    for (const field of definition?.formSpec?.fields ?? []) map.set(field.name, field.label ?? field.name);
    return map;
  }, [definition]);

  const tasksAll = (detail?.tasksAll ?? []) as ExtraTask[];
  const myPending = (detail?.tasks ?? []).filter((task) => task.status === "pending" && task.assignee === me);

  const decide = useCallback(
    async (action: "approve" | "reject"): Promise<void> => {
      if (!detail || myPending.length === 0) return;
      if (!comment.trim()) {
        message.warning("请填写审批意见");
        return;
      }
      setActing(true);
      try {
        await wfApi(`/api/workflow/instances/${encodeURIComponent(detail.instance.id)}/${action}`, {
          method: "POST",
          body: JSON.stringify({ taskId: myPending[0].id, comment: comment.trim() }),
        });
        message.success(action === "approve" ? "已通过" : "已驳回");
        setComment("");
        await load();
        props.onChanged();
      } catch (cause) {
        message.error(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setActing(false);
      }
    },
    [detail, myPending, comment, load, props],
  );

  const withdraw = useCallback(async (): Promise<void> => {
    if (!detail) return;
    setActing(true);
    try {
      await wfApi(`/api/workflow/instances/${encodeURIComponent(detail.instance.id)}/withdraw`, {
        method: "POST",
        body: JSON.stringify({ reason: comment.trim() || undefined }),
      });
      message.success("已撤回流程");
      setComment("");
      await load();
      props.onChanged();
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setActing(false);
    }
  }, [detail, comment, load, props]);

  return (
    <Drawer
      open={Boolean(props.instanceId)}
      onClose={props.onClose}
      width={780}
      title={
        <Space wrap>
          <Typography.Text strong>审批详情</Typography.Text>
          {detail ? (
            <>
              <Typography.Text>{detail.instance.business_key}</Typography.Text>
              <Tag color={wfStatusColor(detail.instance.status)}>{wfStatusLabel(detail.instance.status)}</Tag>
              <Typography.Text type="secondary">
                {definition?.name ?? detail.instance.definition_key}
                {detail.instance.definition_version ? ` v${detail.instance.definition_version}` : ""}
              </Typography.Text>
            </>
          ) : null}
        </Space>
      }
    >
      {loading && !detail ? (
        <div style={{ padding: 40, textAlign: "center" }}><Spin /></div>
      ) : error ? (
        <Alert type="error" showIcon message="加载审批详情失败" description={error} />
      ) : detail ? (
        <Space direction="vertical" size={16} style={{ width: "100%" }}>
          {myPending.length > 0 ? (
            <Alert
              type="warning"
              showIcon
              message={`待你审批：${myPending[0].name}`}
              description={
                <Space direction="vertical" size={8} style={{ width: "100%" }}>
                  <Input.TextArea
                    rows={2}
                    placeholder="填写审批意见（必填）"
                    value={comment}
                    onChange={(event) => setComment(event.target.value)}
                  />
                  <Space>
                    <Button type="primary" loading={acting} onClick={() => void decide("approve")}>通过</Button>
                    <Button danger loading={acting} onClick={() => void decide("reject")}>驳回</Button>
                  </Space>
                </Space>
              }
            />
          ) : detail.instance.status === "running" && detail.instance.withdrawable?.allowed ? (
            <Space>
              <Input
                style={{ width: 320 }}
                placeholder="撤回原因（可选）"
                value={comment}
                onChange={(event) => setComment(event.target.value)}
              />
              <Popconfirm title="确认撤回该流程？" onConfirm={() => void withdraw()}>
                <Button danger loading={acting}>撤回流程</Button>
              </Popconfirm>
            </Space>
          ) : detail.instance.withdrawable && !detail.instance.withdrawable.allowed && detail.instance.status === "running" ? (
            <Typography.Text type="secondary">撤回不可用：{detail.instance.withdrawable.reason}</Typography.Text>
          ) : null}

          <div>
            <Typography.Title level={5} style={{ marginTop: 0 }}>表单数据</Typography.Title>
            <Descriptions bordered size="small" column={2}>
              {Object.entries(detail.instance.data ?? {}).map(([key, value]) => (
                <Descriptions.Item key={key} label={labels.get(key) ?? key}>
                  {formatValue(value)}
                </Descriptions.Item>
              ))}
              {Object.keys(detail.instance.data ?? {}).length === 0 ? (
                <Descriptions.Item label="数据">无</Descriptions.Item>
              ) : null}
            </Descriptions>
          </div>

          <div>
            <Typography.Title level={5}>审批记录</Typography.Title>
            <Table<ExtraTask>
              rowKey="id"
              size="small"
              pagination={false}
              dataSource={tasksAll}
              locale={{ emptyText: "暂无审批记录" }}
              columns={[
                { title: "节点", dataIndex: "name", width: 150 },
                { title: "审批人", dataIndex: "assignee", width: 120 },
                {
                  title: "状态",
                  dataIndex: "status",
                  width: 100,
                  render: (value) => <Tag color={wfStatusColor(String(value))}>{wfStatusLabel(String(value))}</Tag>,
                },
                { title: "意见", dataIndex: "comment", render: (value) => (value ? String(value) : "-") },
              ]}
            />
          </div>

          <div>
            <Typography.Title level={5}>流程记录</Typography.Title>
            {detail.events.length === 0 ? (
              <Typography.Text type="secondary">暂无记录</Typography.Text>
            ) : (
              <Timeline
                items={detail.events.map((event, index) => ({
                  color: event.type.includes("rejected") ? "red" : event.type.includes("completed") ? "green" : "blue",
                  children: (
                    <div key={index}>
                      <Typography.Text strong>{eventLabel(event.type)}</Typography.Text>
                      <div>
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                          {payloadSummary(event.payload)}
                        </Typography.Text>
                      </div>
                    </div>
                  ),
                }))}
              />
            )}
          </div>
        </Space>
      ) : null}
    </Drawer>
  );
}
