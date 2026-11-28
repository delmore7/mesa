/**
 * 驾驶舱外壳（P1 原型化，2026-11-04）。
 *
 * 与 N 卡首版的差异：从「顶部 Tabs」改回原型的**左侧栏 + 页面头**。
 * 不是为了像原型——六个面不是六个同级的表，而是一条工作流：
 *   构建（总览/数据/页面/规则）→ 交付（评审/矩阵/发布）→ 运行（打开业务端）。
 * 侧栏分组把这条顺序变成空间结构，Tab 把它压平成并列。
 *
 * 三条自我约束保持不变：
 *   1. 不 import workbench 的 App/spec-host/命令执行器（产物里没有低码运行时）；
 *   2. 六个面只读，权限矩阵的产物是提案，不是配置；
 *   3. 失败要说清是哪一层（sidecar 没起 vs 请求被拒）。
 */
import { useCallback, useEffect, useMemo, useState, type ReactElement } from "react";
import {
  AppstoreOutlined,
  CodeOutlined,
  DashboardOutlined,
  DatabaseOutlined,
  DiffOutlined,
  ExportOutlined,
  ReloadOutlined,
  RocketOutlined,
  SafetyCertificateOutlined,
} from "@ant-design/icons";
import { Alert, Badge, Button, Layout, Space, Spin, Tag, Tooltip, Typography, theme } from "antd";

import type { CockpitSnapshot } from "../../cockpit/types.ts";
import { isFailure, loadSnapshot, type CockpitFailure } from "./api.ts";
import { ChangesFace } from "./changes.tsx";
import { DataFace } from "./data.tsx";
import { LogicFace } from "./logic.tsx";
import { OverviewFace } from "./overview.tsx";
import { PagesFace } from "./pages.tsx";
import { DesignPage } from "./design/index.tsx";
import { PermissionsFace } from "./permissions.tsx";
import { ReleaseFace } from "./release.tsx";

const { Header, Content, Sider } = Layout;

export type CockpitView = "overview" | "pages" | "logic" | "data" | "permissions" | "release" | "changes" | "design";

interface NavItem {
  key: CockpitView;
  label: string;
  icon: ReactElement;
  group: "构建" | "交付" | "运行";
  desc: string;
}

const NAV: NavItem[] = [
  { key: "overview", label: "项目总览", icon: <DashboardOutlined />, group: "构建", desc: "项目现在到哪一步、下一步做什么" },
  { key: "data", label: "数据与模型", icon: <DatabaseOutlined />, group: "构建", desc: "数据源、模型字段与关系（只读）" },
  { key: "pages", label: "页面树", icon: <AppstoreOutlined />, group: "构建", desc: "页面、元素与菜单入口（只读）" },
  { key: "logic", label: "规则与测试", icon: <CodeOutlined />, group: "构建", desc: "规则/状态机/命令与测试工件（只读）" },
  { key: "changes", label: "变更评审", icon: <DiffOutlined />, group: "交付", desc: "Agent 与 MCP 的提案先到这里；批准后由 CLI 应用" },
  { key: "permissions", label: "权限矩阵", icon: <SafetyCertificateOutlined />, group: "交付", desc: "IAM rolePermissions 的视图；勾选产出提案，不写配置" },
  { key: "release", label: "发布检查", icon: <RocketOutlined />, group: "交付", desc: "现在能不能发、卡在哪一项；没有发布按钮" },
];

function parseHash(hash: string): { view: CockpitView; pageId?: string } {
  const raw = hash.replace(/^#\/?/, "").split("?")[0] ?? "";
  const [first, second] = raw.split("/");
  if (first === "design" && second) return { view: "design", pageId: decodeURIComponent(second) };
  return { view: (NAV.find((item) => item.key === first)?.key ?? "overview") as CockpitView };
}

const DESIGN_META: NavItem = {
  key: "design",
  label: "页面设计",
  icon: <AppstoreOutlined />,
  group: "构建",
  desc: "结构树 + 属性面板 + workbench 实时预览；草稿只在内存，提交为提案",
};

export function CockpitFrame(): ReactElement {
  const [snapshot, setSnapshot] = useState<CockpitSnapshot | null>(null);
  const [failure, setFailure] = useState<CockpitFailure | null>(null);
  const [loading, setLoading] = useState(true);
  const initial = parseHash(window.location.hash);
  const [view, setView] = useState<CockpitView>(initial.view);
  const [designId, setDesignId] = useState<string | undefined>(initial.pageId);
  const { token } = theme.useToken();

  const refresh = useCallback(async () => {
    setLoading(true);
    const result = await loadSnapshot();
    if (isFailure(result)) setFailure(result);
    else {
      setSnapshot(result.snapshot);
      setFailure(null);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const onHash = () => {
      const next = parseHash(window.location.hash);
      setView(next.view);
      setDesignId(next.pageId);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const navigate = useCallback((next: CockpitView) => {
    window.location.hash = `#/${next}`;
  }, []);

  const current = useMemo(
    () => (view === "design" ? DESIGN_META : (NAV.find((item) => item.key === view) ?? NAV[0]!)),
    [view],
  );
  const pending = snapshot?.overview.proposals.pending ?? 0;
  const workbenchUrl = snapshot?.overview.project.workbenchUrl;

  const brand = (
    <div style={{ padding: "18px 18px 12px", borderBottom: `1px solid ${token.colorBorderSecondary}` }}>
      <Space size={10} align="center">
        <div
          style={{
            width: 28,
            height: 28,
            borderRadius: 8,
            background: token.colorPrimary,
            color: "#fffdf8",
            display: "grid",
            placeItems: "center",
            fontSize: 15,
            fontWeight: 700,
          }}
        >
          m
        </div>
        <div>
          <div className="modu-display" style={{ fontSize: 16, fontWeight: 650, letterSpacing: 0.2 }}>modu</div>
          <div style={{ fontSize: 10, letterSpacing: 1.8, color: token.colorTextTertiary }}>COCKPIT</div>
        </div>
      </Space>
    </div>
  );

  const projectCard = snapshot ? (
    <div
      style={{
        margin: "12px 12px 4px",
        padding: "9px 11px",
        border: `1px solid ${token.colorBorderSecondary}`,
        borderRadius: 9,
        background: token.colorFillQuaternary,
      }}
    >
      <div style={{ fontSize: 13, fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
        {snapshot.overview.project.title ?? snapshot.overview.project.id}
      </div>
      <Tooltip title={snapshot.overview.project.dir}>
        <div style={{ fontSize: 11, color: token.colorTextTertiary, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
          {snapshot.overview.project.dir}
        </div>
      </Tooltip>
      <div style={{ marginTop: 6 }}>
        {snapshot.release.ready ? <Tag color="success">检查通过</Tag> : <Tag color="error">{snapshot.release.blocking} 项阻断</Tag>}
        <Tag>{snapshot.overview.project.auth ?? "org"}</Tag>
      </div>
    </div>
  ) : null;

  const nav = (
    <nav style={{ padding: "6px 10px 12px", overflowY: "auto" }}>
      {(["构建", "交付", "运行"] as const).map((group) => (
        <div key={group} style={{ marginTop: 12 }}>
          <div style={{ fontSize: 10.5, letterSpacing: 1.2, color: token.colorTextTertiary, padding: "0 10px 6px" }}>
            {group}
          </div>
          {NAV.filter((item) => item.group === group).map((item) => {
            const active = item.key === view;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => navigate(item.key)}
                style={{
                  width: "100%",
                  display: "flex",
                  alignItems: "center",
                  gap: 9,
                  padding: "8px 10px",
                  marginBottom: 2,
                  border: 0,
                  borderRadius: 8,
                  cursor: "pointer",
                  background: active ? token.colorPrimaryBg : "transparent",
                  color: active ? token.colorPrimary : token.colorText,
                  fontSize: 13,
                  textAlign: "left",
                }}
              >
                <span style={{ fontSize: 15, opacity: active ? 1 : 0.72 }}>{item.icon}</span>
                <span style={{ flex: 1 }}>{item.label}</span>
                {item.key === "changes" && pending > 0 ? <Badge count={pending} size="small" /> : null}
              </button>
            );
          })}
          {group === "运行" ? (
            workbenchUrl ? (
              <a
                href={workbenchUrl}
                target="_blank"
                rel="noreferrer"
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 9,
                  padding: "8px 10px",
                  borderRadius: 8,
                  color: token.colorText,
                  fontSize: 13,
                }}
              >
                <ExportOutlined style={{ opacity: 0.72 }} />
                <span style={{ flex: 1 }}>打开业务端</span>
                <Typography.Text type="secondary" style={{ fontSize: 10 }}>
                  hub
                </Typography.Text>
              </a>
            ) : (
              <Tooltip title="启动时加 --workbench <hub 地址> 才会显示">
                <div style={{ padding: "8px 10px", color: token.colorTextTertiary, fontSize: 13, cursor: "not-allowed" }}>
                  <ExportOutlined style={{ marginRight: 9, opacity: 0.5 }} />
                  打开业务端
                </div>
              </Tooltip>
            )
          ) : null}
        </div>
      ))}
    </nav>
  );

  const header = (
    <Header
      style={{
        background: token.colorBgContainer,
        borderBottom: `1px solid ${token.colorBorderSecondary}`,
        display: "flex",
        alignItems: "center",
        gap: 12,
        paddingInline: 20,
        height: 56,
        lineHeight: "56px",
      }}
    >
      <span className="modu-display" style={{ fontSize: 19, fontWeight: 650 }}>
        {current.label}
      </span>
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        {current.desc}
      </Typography.Text>
      <div style={{ flex: 1 }} />
      {snapshot ? (
        <Typography.Text type="secondary" style={{ fontSize: 11 }}>
          生成于 {new Date(snapshot.generatedAt).toLocaleString()}
        </Typography.Text>
      ) : null}
      <Button size="small" icon={<ReloadOutlined />} onClick={() => void refresh()} loading={loading}>
        刷新
      </Button>
    </Header>
  );

  if (failure) {
    return (
      <Layout style={{ minHeight: "100vh" }}>
        <Content style={{ padding: 24 }}>
          <Alert
            type={failure.kind === "offline" ? "warning" : "error"}
            showIcon
            message={failure.kind === "offline" ? "驾驶舱 sidecar 没有运行" : `请求被拒绝（HTTP ${failure.status ?? "?"}）`}
            description={
              <Space direction="vertical" size={2}>
                {failure.problems.map((problem) => (
                  <Typography.Text key={problem} code={problem.startsWith("    ")}>
                    {problem}
                  </Typography.Text>
                ))}
              </Space>
            }
          />
        </Content>
      </Layout>
    );
  }

  if (!snapshot) {
    return (
      <Layout style={{ minHeight: "100vh" }}>
        <Content style={{ padding: 48, textAlign: "center" }}>
          <Spin tip="读取项目…" />
        </Content>
      </Layout>
    );
  }

  const body = (() => {
    switch (view) {
      case "overview":
        return <OverviewFace snapshot={snapshot} onRefresh={refresh} onNavigate={navigate} />;
      case "changes":
        return <ChangesFace onApplied={refresh} />;
      case "pages":
        return (
          <PagesFace
            snapshot={snapshot}
            onDesign={(id) => {
              window.location.hash = `#/design/${encodeURIComponent(id)}`;
            }}
          />
        );
      case "design":
        return designId ? (
          <DesignPage pageId={designId} snapshot={snapshot} />
        ) : (
          <Alert type="warning" showIcon message="缺少页面 id" description="从页面树的「设计」进入。" />
        );
      case "logic":
        return <LogicFace snapshot={snapshot} />;
      case "data":
        return <DataFace snapshot={snapshot} />;
      case "permissions":
        return <PermissionsFace snapshot={snapshot} onSubmitted={refresh} />;
      case "release":
        return <ReleaseFace snapshot={snapshot} onNavigate={navigate} />;
      default:
        return null;
    }
  })();

  return (
    <Layout style={{ minHeight: "100vh" }}>
      <Sider
        width={224}
        theme="light"
        style={{
          background: token.colorBgContainer,
          borderRight: `1px solid ${token.colorBorderSecondary}`,
          position: "sticky",
          top: 0,
          height: "100vh",
          overflow: "hidden",
        }}
      >
        <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
          {brand}
          {projectCard}
          <div style={{ flex: 1, minHeight: 0 }}>{nav}</div>
          <div style={{ borderTop: `1px solid ${token.colorBorderSecondary}`, padding: "10px 16px 14px" }}>
            <Typography.Text type="secondary" style={{ fontSize: 11, lineHeight: 1.5, display: "block" }}>
              本机只读评审 · 127.0.0.1
              <br />
              提案写 proposals/，应用走 CLI
            </Typography.Text>
          </div>
        </div>
      </Sider>
      <Layout>
        {header}
        <Content style={{ padding: "0 20px 24px", background: token.colorBgLayout }}>
          {snapshot.problems.length > 0 ? (
            <Alert
              style={{ marginTop: 12 }}
              type="warning"
              showIcon
              message={`读取项目时有 ${snapshot.problems.length} 处问题`}
              description={
                <Space direction="vertical" size={1}>
                  {snapshot.problems.slice(0, 8).map((problem) => (
                    <Typography.Text key={problem} style={{ fontSize: 12 }}>
                      {problem}
                    </Typography.Text>
                  ))}
                </Space>
              }
            />
          ) : null}
          <div style={{ paddingTop: 16 }}>{body}</div>
        </Content>
      </Layout>
    </Layout>
  );
}
