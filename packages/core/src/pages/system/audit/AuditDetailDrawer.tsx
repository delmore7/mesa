/**
 * 审计详情（P2）：只读，不提供删除/改写。
 *
 * 明细是 JSON，但页面不把它当代码浏览器：先给「谁/何时/动作/对象/结果」，
 * 原始 detail 收在最后一段可滚动区域。
 */
import type { ReactElement } from "react";
import { Descriptions, Drawer, Space, Tag, Typography } from "antd";

import { SYSTEM_AUDIT_SOURCE_LABEL, type SystemAuditView } from "../../../system/types.ts";

export function AuditDetailDrawer({
  entry,
  onClose,
}: {
  entry: SystemAuditView | null;
  onClose: () => void;
}): ReactElement {
  return (
    <Drawer open={Boolean(entry)} width={620} onClose={onClose} title={entry ? `审计 · ${entry.action}` : ""}>
      {entry ? (
        <Space direction="vertical" size={12} style={{ width: "100%" }}>
          <Descriptions
            size="small"
            column={2}
            items={[
              { key: "time", label: "时间", children: new Date(entry.createdAt).toLocaleString("zh-CN", { hour12: false }) },
              { key: "source", label: "来源", children: <Tag color="blue">{SYSTEM_AUDIT_SOURCE_LABEL[entry.source] ?? entry.source}</Tag> },
              { key: "actor", label: "操作者", children: entry.actor },
              { key: "status", label: "结果", children: entry.status ?? "—" },
              { key: "action", label: "动作", children: <Typography.Text code>{entry.action}</Typography.Text> },
              { key: "entity", label: "对象", children: entry.entityId ? `${entry.entity} · ${entry.entityId}` : entry.entity },
            ]}
          />
          <div>
            <Typography.Text strong style={{ fontSize: 13 }}>明细（原始 JSON）</Typography.Text>
            <pre style={{ maxHeight: 420, overflow: "auto", background: "#faf7ef", padding: 10, borderRadius: 8, fontSize: 11 }}>
              {JSON.stringify(entry.detail ?? {}, null, 2)}
            </pre>
          </div>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            审计只增不改：没有编辑/删除端点。导出在列表页由客户端生成。
          </Typography.Text>
        </Space>
      ) : null}
    </Drawer>
  );
}
