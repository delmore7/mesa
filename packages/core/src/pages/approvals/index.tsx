/**
 * 审批收件箱（P3 v1）：发起、待办、通过/拒绝/转交/撤回；顺序与并行步骤都走这里。
 */
import { useCallback, useEffect, useState } from "react";
import { Alert, Button, Card, Empty, Form, Input, List, Modal, Select, Space, Tag, Typography, message } from "antd";

import { iamStore } from "../../iam/store.ts";
import { isServerMode, serverFetch } from "../../server/config.ts";

interface Step {
  title: string;
  approver?: string;
  approvers?: string[];
  status: "pending" | "approved" | "rejected";
  decisions?: Record<string, string>;
}

interface Instance {
  id: string;
  title: string;
  status: "pending" | "approved" | "rejected" | "cancelled";
  current_step: number;
  steps: Step[] | string;
  created_by: string;
}

interface Delegation {
  id: string;
  from: string;
  to: string;
  startsAt?: string;
  endsAt?: string;
}

interface Definition {
  id: string;
  title: string;
  resource?: string;
  steps: Step[];
}

function stepsOf(instance: Instance): Step[] {
  if (Array.isArray(instance.steps)) return instance.steps;
  try { return JSON.parse(instance.steps) as Step[]; } catch { return []; }
}

function approversOf(step: Step | undefined): string[] {
  if (!step) return [];
  return step.approvers ?? (step.approver ? [step.approver] : []);
}

export function ApprovalsPage(): React.ReactElement {
  const [rows, setRows] = useState<Instance[]>([]);
  const [definitions, setDefinitions] = useState<Definition[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [submitOpen, setSubmitOpen] = useState(false);
  const [transferTarget, setTransferTarget] = useState<string | null>(null);
  const [transferTo, setTransferTo] = useState("");
  const [addSignTarget, setAddSignTarget] = useState<string | null>(null);
  const [addSignTo, setAddSignTo] = useState("");
  const [delegations, setDelegations] = useState<Delegation[]>([]);
  const [delegationOpen, setDelegationOpen] = useState(false);
  const [delegationTo, setDelegationTo] = useState("");
  const [delegationEndsAt, setDelegationEndsAt] = useState("");
  const [submitForm] = Form.useForm<{ approvalId: string; resourceId: string; payload: string }>();

  const currentUserId = iamStore.currentUserId();

  const load = useCallback(async (): Promise<void> => {
    if (!isServerMode()) {
      setError("未连接 server：审批需要 serve 实例");
      return;
    }
    setLoading(true);
    try {
      const [approvalsResponse, definitionsResponse, delegationsResponse] = await Promise.all([
        serverFetch("/api/approvals"),
        serverFetch("/api/approvals/definitions"),
        serverFetch("/api/approvals/delegations"),
      ]);
      const approvalsBody = (await approvalsResponse.json().catch(() => ({}))) as { ok?: boolean; approvals?: Instance[]; error?: { message?: string } };
      const definitionsBody = (await definitionsResponse.json().catch(() => ({}))) as { ok?: boolean; definitions?: Definition[] };
      const delegationsBody = (await delegationsResponse.json().catch(() => ({}))) as { ok?: boolean; delegations?: Delegation[] };
      if (delegationsBody.ok === true) setDelegations(delegationsBody.delegations ?? []);
      if (!approvalsResponse.ok || approvalsBody.ok !== true) setError(approvalsBody.error?.message ?? `HTTP ${approvalsResponse.status}`);
      else {
        setRows(approvalsBody.approvals ?? []);
        setDefinitions(definitionsBody.definitions ?? []);
        setError(null);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const decide = async (id: string, action: "approve" | "reject" | "withdraw"): Promise<void> => {
    const response = await serverFetch(`/api/approvals/instances/${encodeURIComponent(id)}/${action}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    const body = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: { message?: string } };
    if (!response.ok || body.ok !== true) message.error(body.error?.message ?? "操作失败");
    else message.success("已处理");
    await load();
  };

  const submit = async (): Promise<void> => {
    const values = await submitForm.validateFields();
    let payload: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(values.payload || "{}") as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("payload 必须是 JSON 对象");
      payload = parsed as Record<string, unknown>;
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : "payload 不是合法 JSON");
      return;
    }
    const response = await serverFetch(`/api/approvals/${encodeURIComponent(values.approvalId)}/submit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ resourceId: values.resourceId, payload }),
    });
    const body = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: { message?: string } };
    if (!response.ok || body.ok !== true) message.error(body.error?.message ?? "提交失败");
    else {
      message.success("已提交审批");
      setSubmitOpen(false);
      submitForm.resetFields();
    }
    await load();
  };

  const transfer = async (): Promise<void> => {
    if (!transferTarget || !transferTo) return;
    const response = await serverFetch(`/api/approvals/instances/${encodeURIComponent(transferTarget)}/transfer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ to: transferTo }),
    });
    const body = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: { message?: string } };
    if (!response.ok || body.ok !== true) message.error(body.error?.message ?? "转交失败");
    else {
      message.success("已转交");
      setTransferTarget(null);
      setTransferTo("");
    }
    await load();
  };

  const addSign = async (): Promise<void> => {
    if (!addSignTarget || !addSignTo) return;
    const response = await serverFetch(`/api/approvals/instances/${encodeURIComponent(addSignTarget)}/add-sign`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ to: addSignTo }),
    });
    const body = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: { message?: string } };
    if (!response.ok || body.ok !== true) message.error(body.error?.message ?? "加签失败");
    else {
      message.success("已加签");
      setAddSignTarget(null);
      setAddSignTo("");
    }
    await load();
  };

  const createDelegation = async (): Promise<void> => {
    if (!delegationTo) return;
    const response = await serverFetch("/api/approvals/delegations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ to: delegationTo, ...(delegationEndsAt ? { endsAt: new Date(delegationEndsAt).toISOString() } : {}) }),
    });
    const body = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: { message?: string } };
    if (!response.ok || body.ok !== true) message.error(body.error?.message ?? "设置代理失败");
    else {
      message.success("已设置代理");
      setDelegationTo("");
      setDelegationEndsAt("");
      await load();
    }
  };

  const removeDelegation = async (id: string): Promise<void> => {
    const response = await serverFetch(`/api/approvals/delegations/${encodeURIComponent(id)}`, { method: "DELETE" });
    const body = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: { message?: string } };
    if (!response.ok || body.ok !== true) message.error(body.error?.message ?? "删除代理失败");
    else {
      message.success("已删除代理");
      await load();
    }
  };

  return (
    <Card
      title="审批"
      extra={<Space><Button onClick={() => setDelegationOpen(true)}>代理设置</Button><Button type="primary" onClick={() => setSubmitOpen(true)}>发起审批</Button></Space>}
      loading={loading && rows.length === 0}
    >
      {error ? <Alert type="error" showIcon message={error} /> : null}
      <List
        dataSource={rows}
        locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无审批" /> }}
        renderItem={(item) => {
          const steps = stepsOf(item);
          const current = steps[Number(item.current_step ?? 0)];
          const canTransfer = item.status === "pending" && currentUserId !== undefined && approversOf(current).includes(currentUserId);
          return (
            <List.Item
              actions={item.status === "pending" ? [
                <Button key="approve" type="primary" size="small" onClick={() => void decide(item.id, "approve")}>通过</Button>,
                <Button key="reject" danger size="small" onClick={() => void decide(item.id, "reject")}>拒绝</Button>,
                canTransfer ? <Button key="add-sign" size="small" onClick={() => setAddSignTarget(item.id)}>加签</Button> : null,
                canTransfer ? <Button key="transfer" size="small" onClick={() => setTransferTarget(item.id)}>转交</Button> : null,
                item.created_by === currentUserId ? <Button key="withdraw" size="small" onClick={() => void decide(item.id, "withdraw")}>撤回</Button> : null,
              ].filter(Boolean) : [<Tag key="status">{item.status}</Tag>]}
            >
              <List.Item.Meta
                title={<Space>{item.title}<Tag color={item.status === "pending" ? "processing" : item.status === "approved" ? "success" : item.status === "cancelled" ? "default" : "error"}>{item.status}</Tag></Space>}
                description={
                  <Space direction="vertical" size={2}>
                    {steps.map((step, index) => (
                      <Typography.Text key={`${step.title}-${index}`} type={index === Number(item.current_step) && item.status === "pending" ? undefined : "secondary"}>
                        {index + 1}. {step.title} · {approversOf(step).join("/") || "未解析"} · {step.status}
                      </Typography.Text>
                    ))}
                    {current ? <Typography.Text type="secondary">当前：{approversOf(current).join("/")}</Typography.Text> : null}
                  </Space>
                }
              />
            </List.Item>
          );
        }}
      />

      <Modal title="发起审批" open={submitOpen} onOk={() => void submit()} onCancel={() => setSubmitOpen(false)} destroyOnHidden>
        <Form form={submitForm} layout="vertical" initialValues={{ payload: "{}" }}>
          <Form.Item name="approvalId" label="审批定义" rules={[{ required: true }]}>
            <Select options={definitions.map((item) => ({ label: item.title, value: item.id }))} />
          </Form.Item>
          <Form.Item name="resourceId" label="业务对象 id" rules={[{ required: true }]}>
            <Input placeholder="如订单号 / 任务 id" />
          </Form.Item>
          <Form.Item name="payload" label="payload（JSON）" rules={[{ required: true }]}>
            <Input.TextArea rows={5} placeholder='{"amount": 120}' />
          </Form.Item>
        </Form>
      </Modal>

      <Modal title="转交审批" open={transferTarget !== null} onOk={() => void transfer()} onCancel={() => { setTransferTarget(null); setTransferTo(""); }}>
        <Input value={transferTo} onChange={(event) => setTransferTo(event.target.value)} placeholder="转交给 userId" />
      </Modal>
      <Modal title="加签" open={addSignTarget !== null} onOk={() => void addSign()} onCancel={() => { setAddSignTarget(null); setAddSignTo(""); }}>
        <Input value={addSignTo} onChange={(event) => setAddSignTo(event.target.value)} placeholder="加签给 userId" />
      </Modal>
      <Modal title="审批代理" open={delegationOpen} onOk={() => void createDelegation()} onCancel={() => setDelegationOpen(false)} okText="添加代理">
        <Space direction="vertical" size={10} style={{ width: "100%" }}>
          <Typography.Text type="secondary">代理期间，对方可以代表你处理审批；到期时间可留空。</Typography.Text>
          <Input value={delegationTo} onChange={(event) => setDelegationTo(event.target.value)} placeholder="代理给 userId" />
          <Input value={delegationEndsAt} onChange={(event) => setDelegationEndsAt(event.target.value)} placeholder="到期时间（可选，ISO 或 YYYY-MM-DD）" />
          {delegations.length > 0 ? (
            <List
              size="small"
              dataSource={delegations}
              renderItem={(item) => (
                <List.Item actions={item.from === currentUserId ? [<Button key="remove" size="small" danger onClick={() => void removeDelegation(item.id)}>删除</Button>] : []}>
                  {item.from} → {item.to}{item.endsAt ? `（至 ${item.endsAt.slice(0, 10)}）` : ""}
                </List.Item>
              )}
            />
          ) : <Typography.Text type="secondary">还没有代理设置</Typography.Text>}
        </Space>
      </Modal>
    </Card>
  );
}
