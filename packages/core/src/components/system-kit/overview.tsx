/**
 * 系统管理概览（workbench · P2）。
 *
 * 原型的第一屏是「系统管理」概览而不是直接进用户表：先回答「这套骨架里有什么、
 * 最近谁改了什么」，再让人点进具体分区。这里只做只读摘要 + 跳转，不新增写入口。
 *
 * 数据全部来自 `systemStore` 快照与已有的审计端点；不新增查询、不新增存储。
 */
import { useEffect, useState, type ReactElement } from "react";
import { Button, Card, Col, List, Row, Space, Tag, Typography, theme } from "antd";
import { ReloadOutlined } from "@ant-design/icons";

import { systemStore, useSystem } from "../../system/store.ts";
import { getApp } from "../../apps/store.ts";
import type { SystemAuditView, SystemSection } from "../../system/types.ts";

/**
 * 品牌与外观（M6）：把「我是谁、长什么样、说什么语言」摊开给实施看。
 *
 * **只读 + 可复制片段**，不提供在线编辑：`project.json` 与 `theme.json` 是项目文件，
 * 走 git 与 `modu check` 才是它们的写通道（与 iam.json 同一条纪律）。
 * 给个表单直接改文件，等于开第二条写通道，审计与评审都会失守。
 */
export function BrandingCard(): ReactElement {
  const app = getApp();
  const locale = app.locale ?? "zh-CN";
  const manifestSnippet = JSON.stringify(
    { title: app.title, logo: app.logo, accentColor: app.accentColor, locale, defaultRoute: app.defaultRoute },
    null,
    2,
  );
  const themeSnippet = JSON.stringify({ brand: { name: app.title, logo: app.logo } }, null, 2);
  const rows: Array<{ label: string; value: ReactElement | string }> = [
    { label: "应用名称", value: app.title },
    { label: "品牌位", value: app.logo ?? "（未设置，用平台兜底图标）" },
    { label: "主色", value: app.accentColor ?? "（未设置，用主题默认）" },
    { label: "壳语言", value: locale === "en-US" ? "en-US（English）" : "zh-CN（简体中文）" },
    { label: "落地页", value: app.defaultRoute },
  ];
  return (
    <Card size="small" style={{ marginTop: 12 }} title="品牌与外观" extra={<Tag color="default">只读</Tag>}>
      <Row gutter={16}>
        <Col flex="320px">
          <Space direction="vertical" size={2} style={{ width: "100%" }}>
            {rows.map((row) => (
              <div key={row.label} style={{ display: "flex", gap: 8, fontSize: 12 }}>
                <Typography.Text type="secondary" style={{ width: 72, flexShrink: 0 }}>
                  {row.label}
                </Typography.Text>
                <Typography.Text>{row.value}</Typography.Text>
              </div>
            ))}
          </Space>
        </Col>
        <Col flex="auto">
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            改法：编辑 <Typography.Text code>.modu/project.json</Typography.Text>（名称/品牌位/主色/壳语言）与{" "}
            <Typography.Text code>.modu/theme.json</Typography.Text>（品牌名、logo 图片、皮肤），然后跑{" "}
            <Typography.Text code>modu check</Typography.Text>。壳语言只影响 antd 内置文案与日期格式，
            <strong>不翻译页面内容</strong>——页面写什么就是什么。
          </Typography.Text>
          <div style={{ marginTop: 8 }}>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>project.json</Typography.Text>
            <Typography.Paragraph copyable={{ text: manifestSnippet }} style={{ fontSize: 12, marginBottom: 4 }}>
              <pre style={{ margin: 0, fontSize: 12 }}>{manifestSnippet}</pre>
            </Typography.Paragraph>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>theme.json（可选，覆盖品牌名与 logo）</Typography.Text>
            <Typography.Paragraph copyable={{ text: themeSnippet }} style={{ fontSize: 12, marginBottom: 0 }}>
              <pre style={{ margin: 0, fontSize: 12 }}>{themeSnippet}</pre>
            </Typography.Paragraph>
          </div>
        </Col>
      </Row>
    </Card>
  );
}

export function SystemOverview({ onNavigate }: { onNavigate: (section: SystemSection) => void }): ReactElement {
  const state = useSystem();
  const { token } = theme.useToken();
  const [recent, setRecent] = useState<SystemAuditView[]>([]);
  const [loading, setLoading] = useState(false);

  const load = async (): Promise<void> => {
    setLoading(true);
    try {
      setRecent(await systemStore.recentAudit(5));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (state.status !== "ready") return;
    void load();
  }, [state.status]);

  const stats: Array<{ label: string; value: number; hint: string; section: SystemSection }> = [
    { label: "用户", value: state.users.length, hint: `${state.users.filter((user) => user.status === "active").length} 启用`, section: "users" },
    { label: "角色", value: state.roles.length, hint: "按权限码授权", section: "roles" },
    { label: "菜单", value: state.menus.length, hint: "骨架导航", section: "menus" },
    { label: "字典", value: state.dicts.length, hint: `${state.dicts.reduce((sum, dict) => sum + dict.items.length, 0)} 个字典项`, section: "dicts" },
  ];

  return (
    <Card size="small" style={{ marginBottom: 12 }}>
      <Row gutter={16} align="stretch">
        <Col flex="auto">
          <Row gutter={12}>
            {stats.map((item) => (
              <Col key={item.label} flex="1">
                <button
                  type="button"
                  onClick={() => onNavigate(item.section)}
                  style={{
                    width: "100%",
                    textAlign: "left",
                    border: `1px solid ${token.colorBorderSecondary}`,
                    borderRadius: 8,
                    padding: "8px 10px",
                    background: token.colorBgContainer,
                    cursor: "pointer",
                  }}
                >
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>{item.label}</Typography.Text>
                  <div style={{ fontSize: 22, fontWeight: 650, lineHeight: 1.3 }}>{item.value}</div>
                  <Typography.Text type="secondary" style={{ fontSize: 11 }}>{item.hint}</Typography.Text>
                </button>
              </Col>
            ))}
          </Row>
          <Space size={6} style={{ marginTop: 10 }} wrap>
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              本页只管理「系统管理」自身：业务页面/业务菜单属于项目配置，组织树与平台授权走 headless / 驾驶舱。
            </Typography.Text>
          </Space>
        </Col>
        <Col flex="360px">
          <Space style={{ width: "100%", justifyContent: "space-between" }}>
            <Typography.Text strong style={{ fontSize: 13 }}>最近配置变更</Typography.Text>
            <Button size="small" type="text" icon={<ReloadOutlined />} loading={loading} onClick={() => void load()}>
              刷新
            </Button>
          </Space>
          <List
            size="small"
            dataSource={recent}
            locale={{ emptyText: "还没有审计记录" }}
            renderItem={(entry) => (
              <List.Item style={{ paddingInline: 0 }}>
                <Space direction="vertical" size={0} style={{ width: "100%" }}>
                  <Space size={6}>
                    <Tag color="blue">{entry.action}</Tag>
                    <Typography.Text style={{ fontSize: 12 }}>{entry.actor}</Typography.Text>
                  </Space>
                  <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                    {new Date(entry.createdAt).toLocaleString("zh-CN", { hour12: false })}
                  </Typography.Text>
                </Space>
              </List.Item>
            )}
          />
        </Col>
      </Row>
    </Card>
  );
}
