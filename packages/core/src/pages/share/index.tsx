/** 分享页（P6）：匿名打开 token，只读展示单条记录。 */
import { useEffect, useState } from "react";
import { Alert, Card, Descriptions, Spin, Typography } from "antd";

import { getServerUrl } from "../../server/config.ts";

export function SharePage({ token }: { token: string }): React.ReactElement {
  const [row, setRow] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!token) { setError("缺少分享 token"); return; }
    void (async () => {
      try {
        const response = await fetch(`${getServerUrl().replace(/\/+$/, "")}/api/share/${encodeURIComponent(token)}`);
        const body = (await response.json().catch(() => ({}))) as { ok?: boolean; row?: Record<string, unknown>; error?: { message?: string } };
        if (!response.ok || body.ok !== true || !body.row) setError(body.error?.message ?? `HTTP ${response.status}`);
        else setRow(body.row);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    })();
  }, [token]);

  return (
    <div style={{ maxWidth: 880, margin: "48px auto", padding: "0 16px" }}>
      <Card title="分享记录">
        {error ? <Alert type="error" showIcon message={error} /> : row ? (
          <Descriptions column={1} bordered size="small">
            {Object.entries(row).map(([key, value]) => (
              <Descriptions.Item key={key} label={key}>
                <Typography.Text>{value === null || value === undefined ? "—" : typeof value === "object" ? JSON.stringify(value) : String(value)}</Typography.Text>
              </Descriptions.Item>
            ))}
          </Descriptions>
        ) : <Spin />}
      </Card>
    </div>
  );
}
