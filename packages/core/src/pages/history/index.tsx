/**
 * 变更历史（P3 v1）：按 resource + rowId 看快照与字段 diff。
 * 只读；权限在服务端按资源 read 权限码校验。
 */
import { useState } from "react";
import { Alert, Button, Card, Descriptions, Empty, Input, List, Space, Tag, Typography } from "antd";

import { isServerMode, serverFetch } from "../../server/config.ts";

interface Change { field: string; before: unknown; after: unknown }
interface Entry { id: string; action: string; actor?: string; command?: string; run_id?: string; created_at?: string; changes: Change[] }

export function HistoryPage(): React.ReactElement {
  const [resource, setResource] = useState("modu_app.tasks");
  const [rowId, setRowId] = useState("");
  const [entries, setEntries] = useState<Entry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = async (): Promise<void> => {
    if (!isServerMode()) { setError("未连接 server：变更历史需要 serve 实例"); return; }
    if (!resource || !rowId) { setError("请填写 resource 与 rowId"); return; }
    setLoading(true);
    try {
      const response = await serverFetch(`/api/history?resource=${encodeURIComponent(resource)}&rowId=${encodeURIComponent(rowId)}`);
      const body = (await response.json().catch(() => ({}))) as { ok?: boolean; entries?: Entry[]; error?: { message?: string } };
      if (!response.ok || body.ok !== true) setError(body.error?.message ?? `HTTP ${response.status}`);
      else { setEntries(body.entries ?? []); setError(null); }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally { setLoading(false); }
  };

  return (
    <Card title="变更历史" loading={loading}>
      <Space wrap style={{ marginBottom: 16 }}>
        <Input value={resource} onChange={(event) => setResource(event.target.value)} placeholder="modu_app.tasks" style={{ width: 220 }} />
        <Input value={rowId} onChange={(event) => setRowId(event.target.value)} placeholder="行 id" style={{ width: 220 }} />
        <Button type="primary" onClick={() => void load()}>查询</Button>
      </Space>
      {error ? <Alert type="error" showIcon message={error} /> : null}
      <List
        dataSource={entries}
        locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无历史" /> }}
        renderItem={(entry) => (
          <List.Item>
            <List.Item.Meta
              title={<Space><Tag>{entry.action}</Tag><Typography.Text>{entry.command ?? "—"}</Typography.Text><Typography.Text type="secondary">{entry.actor ?? "—"} · {entry.created_at ?? ""}</Typography.Text></Space>}
              description={
                <Descriptions size="small" column={1} bordered>
                  {(entry.changes ?? []).map((change) => (
                    <Descriptions.Item key={change.field} label={change.field}>
                      <Typography.Text delete>{JSON.stringify(change.before)}</Typography.Text>
                      {" → "}
                      <Typography.Text strong>{JSON.stringify(change.after)}</Typography.Text>
                    </Descriptions.Item>
                  ))}
                </Descriptions>
              }
            />
          </List.Item>
        )}
      />
    </Card>
  );
}
