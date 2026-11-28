/**
 * 站内通知中心（P3 v1）：未读数、列表、单条/全部已读。
 * 只读 + 已读标记，全部走 server 端点；无 server 时给明确提示，不回退本地假数据。
 */
import { useCallback, useEffect, useState } from "react";
import { Alert, Badge, Button, Card, Empty, List, Space, Tag, Typography } from "antd";

import { applyHref } from "../../router/hashRouter.tsx";
import { isServerMode } from "../../server/config.ts";
import { serverFetch } from "../../server/config.ts";

interface NotificationRow {
  id: string;
  title: string;
  body?: string | null;
  link?: string | null;
  read?: boolean;
  created_at?: string;
}

export function NotificationsPage(): React.ReactElement {
  const [rows, setRows] = useState<NotificationRow[]>([]);
  const [unread, setUnread] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    if (!isServerMode()) {
      setError("未连接 server：通知中心需要 serve 实例");
      return;
    }
    setLoading(true);
    try {
      const response = await serverFetch("/api/notifications?limit=100");
      const body = (await response.json().catch(() => ({}))) as { ok?: boolean; notifications?: NotificationRow[]; unread?: number; error?: { message?: string } };
      if (!response.ok || body.ok !== true) {
        setError(body.error?.message ?? `HTTP ${response.status}`);
        return;
      }
      setRows(body.notifications ?? []);
      setUnread(Number(body.unread ?? 0));
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const markRead = async (id: string): Promise<void> => {
    await serverFetch(`/api/notifications/${encodeURIComponent(id)}/read`, { method: "POST" });
    await load();
  };
  const markAll = async (): Promise<void> => {
    await serverFetch("/api/notifications/read-all", { method: "POST" });
    await load();
  };

  return (
    <Card
      title={<Space><Badge count={unread} size="small"><Typography.Text strong>通知中心</Typography.Text></Badge></Space>}
      extra={<Button onClick={() => void markAll()} disabled={unread === 0}>全部已读</Button>}
      loading={loading && rows.length === 0}
    >
      {error ? <Alert type="error" showIcon message={error} /> : null}
      <List
        dataSource={rows}
        locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无通知" /> }}
        renderItem={(item) => (
          <List.Item
            actions={[
              item.read ? <Tag key="read">已读</Tag> : <Button key="mark" size="small" onClick={() => void markRead(item.id)}>标记已读</Button>,
            ]}
          >
            <List.Item.Meta
              title={
                item.link ? (
                  <a onClick={() => {
                    if (item.link!.startsWith("http")) window.open(item.link!, "_blank", "noreferrer");
                    else applyHref(item.link!);
                  }}>{item.title}</a>
                ) : item.title
              }
              description={item.body ?? undefined}
            />
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>{item.created_at ?? ""}</Typography.Text>
          </List.Item>
        )}
      />
    </Card>
  );
}
