/** 附件管理器（P6）：列出项目附件元数据，下载/删除自己的附件。 */
import { useCallback, useEffect, useState } from "react";
import { Alert, Button, Card, Popconfirm, Space, Table, Tag, Typography, message } from "antd";

import { isServerMode, serverFetch } from "../../server/config.ts";
import { AttachmentPreviewModal } from "./AttachmentPreviewModal.tsx";

interface AttachmentRow {
  id: string;
  filename: string;
  mime: string;
  size: number;
  actor: string;
  created_at: string;
}

export function AttachmentsPage(): React.ReactElement {
  const [rows, setRows] = useState<AttachmentRow[]>([]);
  const [preview, setPreview] = useState<AttachmentRow | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    if (!isServerMode()) { setError("未连接 server：附件管理器需要 serve 实例"); return; }
    setLoading(true);
    try {
      const response = await serverFetch("/api/attachments?limit=200");
      const body = (await response.json().catch(() => ({}))) as { ok?: boolean; attachments?: AttachmentRow[]; error?: { message?: string } };
      if (!response.ok || body.ok !== true) setError(body.error?.message ?? `HTTP ${response.status}`);
      else { setRows(body.attachments ?? []); setError(null); }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const download = async (row: AttachmentRow): Promise<void> => {
    const response = await serverFetch(`/api/attachments/${encodeURIComponent(row.id)}`);
    if (!response.ok) { message.error("下载失败"); return; }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = row.filename;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const remove = async (row: AttachmentRow): Promise<void> => {
    const response = await serverFetch(`/api/attachments/${encodeURIComponent(row.id)}`, { method: "DELETE" });
    const body = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: { message?: string } };
    if (!response.ok || body.ok !== true) message.error(body.error?.message ?? "删除失败");
    else { message.success("已删除"); await load(); }
  };

  return (
    <>
    <Card title="附件" loading={loading && rows.length === 0} extra={<Button onClick={() => void load()}>刷新</Button>}>
      {error ? <Alert type="error" showIcon message={error} /> : null}
      <Table<AttachmentRow>
        rowKey="id"
        dataSource={rows}
        pagination={false}
        columns={[
          { title: "文件名", dataIndex: "filename", render: (value: string, row) => <Space><Typography.Text>{value}</Typography.Text><Tag>{row.mime}</Tag></Space> },
          { title: "大小", dataIndex: "size", width: 120, render: (value: number) => `${(value / 1024).toFixed(1)} KB` },
          { title: "上传者", dataIndex: "actor", width: 160 },
          { title: "时间", dataIndex: "created_at", width: 190 },
          {
            title: "操作",
            width: 220,
            render: (_: unknown, row) => (
              <Space>
                <Button size="small" onClick={() => setPreview(row)}>预览</Button>
                <Button size="small" onClick={() => void download(row)}>下载</Button>
                <Popconfirm title="删除这个附件？" onConfirm={() => void remove(row)}>
                  <Button size="small" danger>删除</Button>
                </Popconfirm>
              </Space>
            ),
          },
        ]}
      />
    </Card>
    <AttachmentPreviewModal
      key={preview?.id ?? "closed"}
      attachment={preview}
      onClose={() => setPreview(null)}
      onDownload={() => {
        if (preview) void download(preview);
      }}
    />
    </>
  );
}
