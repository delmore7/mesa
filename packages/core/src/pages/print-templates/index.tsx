/**
 * 打印模板中心（P3 v1）：只读模板列表 + HTML 预览 + 生成 PDF 附件。
 * 模板文件仍走 .modu/templates，写入不经过页面。
 */
import { useEffect, useState } from "react";
import { Alert, Button, Card, Input, List, Select, Space, Typography, message } from "antd";

import { isServerMode, serverFetch } from "../../server/config.ts";

interface Template { id: string; title: string; description?: string; page: Record<string, unknown> }

export function PrintTemplatesPage(): React.ReactElement {
  const [templates, setTemplates] = useState<Template[]>([]);
  const [selected, setSelected] = useState<string>();
  const [dataText, setDataText] = useState("{}");
  const [html, setHtml] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!isServerMode()) { setError("未连接 server：打印模板中心需要 serve 实例"); return; }
    void serverFetch("/api/print/templates")
      .then(async (response) => {
        const body = (await response.json().catch(() => ({}))) as { ok?: boolean; templates?: Template[]; error?: { message?: string } };
        if (!response.ok || body.ok !== true) setError(body.error?.message ?? `HTTP ${response.status}`);
        else {
          setTemplates(body.templates ?? []);
          setSelected(body.templates?.[0]?.id);
        }
      })
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)));
  }, []);

  const dataOf = (): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(dataText || "{}") as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("data 必须是 JSON 对象");
      return parsed as Record<string, unknown>;
    } catch (cause) {
      message.error(cause instanceof Error ? cause.message : "data 不是合法 JSON");
      return null;
    }
  };

  const preview = async (): Promise<void> => {
    if (!selected) return;
    const data = dataOf();
    if (!data) return;
    setLoading(true);
    try {
      const response = await serverFetch(`/api/print/templates/${encodeURIComponent(selected)}/preview`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ data }),
      });
      const body = (await response.json().catch(() => ({}))) as { ok?: boolean; html?: string; error?: { message?: string } };
      if (!response.ok || body.ok !== true) setError(body.error?.message ?? `HTTP ${response.status}`);
      else { setHtml(body.html ?? ""); setError(null); }
    } finally { setLoading(false); }
  };

  const render = async (): Promise<void> => {
    if (!selected) return;
    const data = dataOf();
    if (!data) return;
    setLoading(true);
    try {
      const response = await serverFetch(`/api/print/templates/${encodeURIComponent(selected)}/render`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ data }),
      });
      const body = (await response.json().catch(() => ({}))) as { ok?: boolean; printed?: { attachmentId?: string; filename?: string }; error?: { message?: string } };
      if (!response.ok || body.ok !== true || !body.printed?.attachmentId) {
        setError(body.error?.message ?? "生成 PDF 失败");
        return;
      }
      const file = await serverFetch(`/api/attachments/${encodeURIComponent(body.printed.attachmentId)}`);
      const blob = await file.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = body.printed.filename ?? "print.pdf";
      link.click();
      URL.revokeObjectURL(url);
      setError(null);
    } finally { setLoading(false); }
  };

  return (
    <Card title="打印模板中心" loading={loading}>
      {error ? <Alert type="error" showIcon message={error} /> : null}
      <Space direction="vertical" size={12} style={{ width: "100%" }}>
        <Space wrap>
          <Select style={{ width: 260 }} value={selected} onChange={setSelected} options={templates.map((item) => ({ label: item.title, value: item.id }))} />
          <Button type="primary" onClick={() => void preview()} disabled={!selected}>预览</Button>
          <Button onClick={() => void render()} disabled={!selected}>生成 PDF</Button>
        </Space>
        <Input.TextArea rows={6} value={dataText} onChange={(event) => setDataText(event.target.value)} placeholder='{"orderNo":"A-001"}' />
        {html ? <iframe title="print-preview" sandbox="" srcDoc={html} style={{ width: "100%", minHeight: 480, border: "1px solid #ddd", background: "#fff" }} /> : null}
        <List
          size="small"
          dataSource={templates}
          locale={{ emptyText: <Typography.Text type="secondary">暂无模板（放 .modu/templates/&lt;id&gt;.html）</Typography.Text> }}
          renderItem={(item) => <List.Item>{item.title} <Typography.Text type="secondary">{item.id}</Typography.Text>{item.description ? ` · ${item.description}` : ""}</List.Item>}
        />
      </Space>
    </Card>
  );
}
