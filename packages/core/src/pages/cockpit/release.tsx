/**
 * 发布检查（驾驶舱第七面；六项检查见 `modu-server/src/cockpitRelease.ts`）。
 *
 * 这一面**没有发布按钮**：D6 明确不做发布端点。它只回答「现在能不能发」，
 * 以及「不能发的话卡在哪一项」。真正的动作是 CLI（`modu change apply` / `modu env promote`）。
 *
 * `warn` 与 `fail` 分开显示是有意的：全部当 fail 会让检查变成噪音，人就开始无脑忽略；
 * 全部当 warn 等于没有检查。
 */
import type { ReactElement } from "react";
import { Alert, Button, Card, Descriptions, Empty, List, Space, Tag, Typography } from "antd";
import { SafetyCertificateOutlined } from "@ant-design/icons";

import type { CockpitSnapshot } from "../../cockpit/types.ts";
import { statusColor } from "./status.ts";
import type { CockpitView } from "./frame.tsx";
import { CommandLine } from "./change-detail.tsx";

export function ReleaseFace({
  snapshot,
  onNavigate,
}: {
  snapshot: CockpitSnapshot;
  onNavigate?: (view: CockpitView) => void;
}): ReactElement {
  const { release } = snapshot;
  const fails = release.checks.filter((check) => check.status === "fail");
  const warns = release.checks.filter((check) => check.status === "warn");

  return (
    <Space direction="vertical" size={12} style={{ width: "100%" }}>
      <Alert
        type={release.ready ? "success" : "error"}
        showIcon
        message={release.ready ? "发布检查通过（可发布）" : `${release.blocking} 项阻断发布`}
        description={
          release.ready
            ? warns.length > 0
              ? `另有 ${warns.length} 项告警：可以发，但要认下来（见下）`
              : "六项检查全绿"
            : `${fails.map((check) => check.label).join("、")} 未通过`
        }
        action={
          onNavigate ? (
            <Button size="small" icon={<SafetyCertificateOutlined />} onClick={() => onNavigate("permissions")}>
              去看权限矩阵
            </Button>
          ) : null
        }
      />

      <Card size="small" title="六项检查">
        <List
          size="small"
          dataSource={release.checks}
          renderItem={(check) => (
            <List.Item>
              <Space direction="vertical" size={2} style={{ width: "100%" }}>
                <Space>
                  <Tag color={statusColor(check.status)}>{check.status}</Tag>
                  <Typography.Text strong>{check.label}</Typography.Text>
                  <Typography.Text type={check.status === "ok" ? "secondary" : undefined}>{check.detail}</Typography.Text>
                </Space>
                {check.hint ? (
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    → {check.hint}
                  </Typography.Text>
                ) : null}
              </Space>
            </List.Item>
          )}
        />
      </Card>

      <Card size="small" title="版本记录">
        {release.version ? (
          <Descriptions
            size="small"
            column={3}
            items={[
              { key: "version", label: "版本", children: release.version.version },
              { key: "at", label: "时间", children: new Date(release.version.at).toLocaleString() },
              { key: "note", label: "备注", children: release.version.note ?? "-" },
            ]}
          />
        ) : (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有版本记录（.modu/releases.json 不存在）" />
        )}
        <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 8, marginBottom: 0 }}>
          版本记录由 CLI 写入：<Typography.Text code>modu release note --version &lt;v&gt; --note "…"</Typography.Text>
          （检查未过时默认拒绝，<Typography.Text code>--force</Typography.Text> 才能压）。
        </Typography.Paragraph>
      </Card>

      <Card size="small" title="改 → 看 → 晋升（全部走 CLI）">
        <Space direction="vertical" size={8} style={{ width: "100%" }}>
          <CommandLine label="1. 应用到 UAT" command="modu change apply <id> --target uat" />
          <CommandLine label="2. 在 UAT 点得通后晋升" command="modu env promote uat" />
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            点击即写生产配置的 HTTP 端点不做（D6）；驾驶舱自始至终不碰生产目录。
          </Typography.Text>
        </Space>
      </Card>
    </Space>
  );
}
